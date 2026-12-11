#!/usr/bin/env node
/**
 * CONF-3 — re-runnable mutation evidence.
 *
 * The spec says a runtime rule is proven by showing that BREAKING the behaviour turns
 * the test red, and that evidence which cannot be re-run on demand is a memory, not a
 * test. This runner holds every mutation this binding's conformance file cites.
 *
 * For each mutation it:
 *   1. asserts every `find` snippet occurs EXACTLY ONCE in its file — a snippet that
 *      no longer matches means the source moved and the mutation went stale, which is
 *      reported as a failure rather than silently skipped;
 *   2. writes the mutated file, runs the named check, and records whether it went red;
 *   3. restores the original bytes, always — on success, on failure, and on SIGINT.
 *
 * A check is unit files (`npm test`, no server) and contract files (`*-contract.test.ts`,
 * which run against the SDK test clone, spec CONF-2). Two modes:
 *
 *   npm run test:mutations
 *       Runs each mutation's unit files. A mutation they turn red is RED. One that names
 *       contract files and survives its unit files, or names no unit file, needs the clone,
 *       and is listed with the command that runs it there. Exit 0 when the baseline is
 *       green, no mutation is stale, and every mutation is RED or needs the clone.
 *
 *   npm run test:mutations -- --contract --pass N
 *       Runs the mutations that need the clone, after a reseed (contract-fixture/README.md
 *       names the environment). What a run writes stays on the clone, so every run takes a
 *       pass of its own (test/helpers/contract-worlds.ts): the baseline of each contract
 *       file takes pass N, and the j-th mutation naming a file, in table order, takes pass
 *       N + 1 + j of that file. `npm run test:contract` takes pass 0, so N is 1 after one
 *       contract run. Exit 0 when the baseline is green and every one of them is RED.
 *
 * Either mode takes mutation ids to run only those.
 *
 * It never writes to the checkout it is started from. It runs in a temporary git worktree at
 * HEAD with the checkout's uncommitted changes and untracked files copied in, and
 * `node_modules` linked, so the SDK under test is the one the checkout resolves. The worktree
 * is removed afterwards. Imported, it only exports the table.
 */
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const vitest = (...files) => ({ label: `vitest ${files.join(' ')}`, files });
const typecheck = { label: 'tsc --noEmit', cmd: 'npx', args: ['tsc', '--noEmit'] };

/** A contract file runs against the SDK test clone; every other test file is a unit file. */
export const isContractFile = (file) => file.endsWith('-contract.test.ts');

const TIMER_BLOCK = [
    '    const timer = setTimeout(() => {',
    '        if (cancelled) return;',
    '        pastHydration = true;',
    '        adopt();',
    '    }, 0);',
].join('\n');

/** Each mutation names the rule(s) it is evidence for. */
export const MUTATIONS = [
    {
        id: 'M1',
        rules: 'BIND-1, SSR-1',
        what: 'useWriteEnabled collapses to a naive useSignal passthrough (no SSR guard, no hydration latch)',
        file: 'src/composables.ts',
        edits: [
            {
                find: 'if (!isBrowser) return shallowRef<boolean | undefined>(undefined);',
                replace: 'return useSignal(writeEnabled);',
            },
        ],
        check: vitest('src/composables.test.ts', 'src/rendered.test.ts'),
    },
    {
        id: 'M2',
        rules: 'BIND-1',
        what: 'hydration latch becomes a microtask instead of a macrotask',
        file: 'src/composables.ts',
        edits: [
            {
                find: TIMER_BLOCK,
                replace: TIMER_BLOCK.replace(
                    '    const timer = setTimeout(() => {',
                    '    const timer = 0 as unknown as ReturnType<typeof setTimeout>;\n    void Promise.resolve().then(() => {'
                ).replace('    }, 0);', '    });'),
            },
        ],
        check: vitest('src/composables.test.ts'),
    },
    {
        id: 'M3',
        rules: 'GATE-8',
        what: 'the tri-state is defaulted: undefined becomes false on the SSR and hydration paths',
        file: 'src/composables.ts',
        edits: [
            {
                find: 'if (!isBrowser) return shallowRef<boolean | undefined>(undefined);',
                replace: 'if (!isBrowser) return shallowRef<boolean | undefined>(false);',
            },
            {
                find: 'const value = shallowRef<boolean | undefined>(undefined);',
                replace: 'const value = shallowRef<boolean | undefined>(false);',
            },
        ],
        check: vitest('src/composables.test.ts', 'src/rendered.test.ts'),
    },
    {
        id: 'M4a',
        rules: 'GRANT-2',
        what: 'refToWriteGrant snapshots the Ref value instead of returning a provider (too tight)',
        file: 'src/adapters.ts',
        edits: [
            {
                find: 'if (isRef(grant)) return () => grant.value;',
                replace: 'if (isRef(grant)) return grant.value ?? undefined;',
            },
        ],
        check: vitest('src/adapters.test.ts'),
    },
    {
        id: 'M4b',
        rules: 'GRANT-2',
        what: 'refToWriteGrant reads eagerly but still returns a function (too loose)',
        file: 'src/adapters.ts',
        edits: [
            {
                find: 'if (isRef(grant)) return () => grant.value;',
                replace: 'if (isRef(grant)) { const captured = grant.value; return () => captured; }',
            },
        ],
        check: vitest('src/adapters.test.ts', 'src/destructuring.test.ts'),
    },
    {
        id: 'M6',
        rules: 'BIND-5, GATE-7',
        what: "a module-level memo in front of t() — Angular's shipped shape",
        file: 'src/composables.ts',
        edits: [
            {
                find: '    return scope ? shallowRef(scope.t) : useSignal(tSignal);',
                replace: [
                    '    const memo: Map<string, string> = ((globalThis as Record<string, unknown>).__lsMutationMemo ??= new Map()) as Map<string, string>;',
                    '    void scope;',
                    '    const inner = useSignal(tSignal);',
                    '    const cached = ((phrase: string, ...rest: unknown[]) => {',
                    '        if (!memo.has(phrase)) memo.set(phrase, (inner.value as unknown as (...a: unknown[]) => string)(phrase, ...rest));',
                    '        return memo.get(phrase);',
                    '    }) as unknown as TFunction;',
                    '    return shallowRef(cached) as Readonly<ShallowRef<TFunction>>;',
                ].join('\n'),
            },
        ],
        check: vitest('src/route-reentry.test.ts'),
    },
    {
        id: 'M7',
        rules: 'BIND-6, BIND-1',
        what: 'forwarded methods are no longer bound to the core (destructuring breaks)',
        file: 'src/index.ts',
        edits: [
            {
                find: 'const bound = (value as (...args: unknown[]) => unknown).bind(target);',
                replace: 'const bound = value;',
            },
        ],
        check: vitest('src/destructuring.test.ts', 'src/surface.test.ts'),
    },
    {
        id: 'M8',
        rules: 'BIND-6',
        what: 'the bound-member identity cache is removed (LangsysApp.foo !== LangsysApp.foo)',
        file: 'src/index.ts',
        edits: [{ find: 'if (cached && cached.source === value) return cached.bound;', replace: '' }],
        check: vitest('src/destructuring.test.ts'),
    },
    {
        id: 'M9',
        rules: 'BIND-6',
        what: "accessor-computed values are bound too (wraps get t()'s TFunction)",
        file: 'src/index.ts',
        edits: [{ find: 'if (!isCoreMethod(target, prop)) return value;', replace: '' }],
        check: vitest('src/surface.test.ts'),
    },
    {
        id: 'M10',
        rules: 'BIND-6, GRANT-3',
        what: "the setWriteGrant override is hidden, handing back the core's own method",
        file: 'src/index.ts',
        edits: [
            {
                find: 'if (Object.prototype.hasOwnProperty.call(overrides, prop)) {',
                replace: "if (Object.prototype.hasOwnProperty.call(overrides, prop) && prop !== 'setWriteGrant') {",
            },
        ],
        check: vitest('src/surface.test.ts', 'src/destructuring.test.ts'),
    },
    {
        id: 'M11',
        rules: 'BIND-6',
        what: 'one public core member is dropped from the forwarded surface',
        file: 'src/index.ts',
        edits: [
            {
                find: 'const value = Reflect.get(target, prop, target);',
                replace:
                    "if (prop === 'getDialCodes') return undefined;\n        const value = Reflect.get(target, prop, target);",
            },
        ],
        check: vitest('src/surface.test.ts'),
    },
    {
        id: 'M12',
        rules: 'BIND-2, GATE-8',
        what: 'the raw writeEnabled signal is re-exported',
        file: 'src/index.ts',
        edits: [
            {
                find: '// The absence is pinned by `src/write-enabled-absence.test.ts`.',
                replace:
                    "// The absence is pinned by `src/write-enabled-absence.test.ts`.\nexport { writeEnabled } from 'langsys-js-typescript';",
            },
        ],
        check: vitest('src/write-enabled-absence.test.ts'),
    },
    {
        id: 'M13',
        rules: 'BIND-6',
        what: 'the exported type widens to include core-private members',
        file: 'src/index.ts',
        edits: [
            {
                find: "export type LangsysAppVue = Omit<typeof _LangsysApp, 'init' | 'setWriteGrant'> & {",
                replace: 'export type LangsysAppVue = Record<string, any> & {',
            },
        ],
        check: typecheck,
    },
    {
        id: 'M14',
        rules: 'MARK-1',
        what: 'a fallback block (a component in its slot) no longer stamps its explicit custom_id',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '{ ref: host, ...(props.custom_id ? { [CONTENT_BLOCK_MARKER_ATTR]: props.custom_id } : {}) },',
                replace: '{ ref: host },',
            },
        ],
        check: vitest('src/block-ssr.test.ts'),
    },
    {
        id: 'M15',
        rules: 'MARK-1, SRV-1',
        what: "the rendered block's host attributes (its id, its resolved marker) are not stamped",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: 'return h(props.tag, { ref: host, ...rendered.hostAttrs }, [',
                replace: 'return h(props.tag, { ref: host }, [',
            },
        ],
        check: vitest('src/marker-ssr.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M16',
        rules: 'SRV-4',
        what: 'the synchronous seed is not forwarded through the binding',
        file: 'src/index.ts',
        edits: [
            {
                find: 'const value = Reflect.get(target, prop, target);',
                replace:
                    "if (prop === 'seedCatalog') return undefined;\n        const value = Reflect.get(target, prop, target);",
            },
        ],
        check: vitest('src/hydration-handoff.test.ts'),
    },
    {
        id: 'M17',
        rules: 'MARK-1',
        what: "a fallback block stamps its explicit id under an attribute name other than the core's",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '{ [CONTENT_BLOCK_MARKER_ATTR]: props.custom_id }',
                replace: "{ ['data-ls-content-block']: props.custom_id }",
            },
        ],
        check: vitest('src/block-ssr.test.ts'),
    },
    {
        id: 'M18',
        rules: 'BIND-4',
        what: 'the Vue config gains a key the core does not define',
        file: 'src/index.ts',
        edits: [
            {
                find: "export interface iLangsysInitConfig extends Omit<iVanillaInitConfig, 'UserLocaleStore' | 'writeGrant'> {",
                replace:
                    "export interface iLangsysInitConfig extends Omit<iVanillaInitConfig, 'UserLocaleStore' | 'writeGrant'> {\n    notACoreConfigKey?: string;",
            },
        ],
        check: typecheck,
    },
    {
        id: 'M19',
        rules: 'GRANT-3',
        what: "the setWriteGrant override hands back its own promise, not the core's re-authorization",
        file: 'src/index.ts',
        edits: [
            {
                find: 'return _LangsysApp.setWriteGrant(refToWriteGrant(grant));',
                replace: 'void _LangsysApp.setWriteGrant(refToWriteGrant(grant));\n        return Promise.resolve();',
            },
        ],
        check: vitest('src/destructuring.test.ts'),
    },
    {
        id: 'M20',
        rules: 'WIRE-5',
        what: 'LangsysAppAPI is no longer re-exported',
        file: 'src/index.ts',
        edits: [{ find: "export { LangsysAppAPI } from 'langsys-js-typescript';", replace: '' }],
        check: vitest('src/surface.test.ts'),
    },
    {
        id: 'M21',
        rules: 'WIRE-5',
        what: "the binding's init override drops apiUrl on the way to the core",
        file: 'src/index.ts',
        edits: [
            {
                find: 'writeGrant: refToWriteGrant(config.writeGrant),',
                replace: 'writeGrant: refToWriteGrant(config.writeGrant),\n            apiUrl: undefined,',
            },
        ],
        check: vitest('src/api-redirect.test.ts'),
    },
    // M22 and M23 mutate the route HARNESS, not the implementation. They prove the route suite's two
    // controls fire in the graded cases, so a "does not re-enter" verdict there cannot come from a
    // harness that never moved the URL or never re-rendered — the traps the Angular lane measured.
    {
        id: 'M22',
        rules: 'HINT-4, BIND-5 (harness control)',
        what: 'the route harness uses a history that never moves the URL',
        file: 'src/route-reentry.test.ts',
        edits: [
            {
                find: 'history: RouterHistory = createWebHashHistory()',
                replace: 'history: RouterHistory = createMemoryHistory()',
            },
        ],
        check: vitest('src/route-reentry.test.ts'),
    },
    {
        id: 'M23',
        rules: 'HINT-4, BIND-5 (harness control)',
        what: 'the route harness reads each navigation before it settles and Vue re-renders',
        file: 'src/route-reentry.test.ts',
        edits: [
            {
                find: 'async go(path: string, settle = true): Promise<Nav> {',
                replace: 'async go(path: string, settle = false): Promise<Nav> {',
            },
        ],
        check: vitest('src/route-reentry.test.ts'),
    },
    {
        id: 'M24',
        rules: 'GATE-10',
        what: '<Translate> registers its block without handing the core its host, so no resolved ancestor is seen and an enclosing DOM class takes it over',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '                ...options(),\n                host: host.value,\n',
                replace: '                ...options(),\n',
            },
        ],
        check: vitest('src/resolved-contract.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M25',
        rules: 'GATE-10',
        what: '<Phrase> registers its phrase without handing the core its host',
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: '                params: props.params,\n                host: host.value,\n',
                replace: '                params: props.params,\n',
            },
        ],
        check: vitest('src/resolved-contract.test.ts'),
    },
    {
        id: 'M26',
        rules: 'HINT-13',
        what: "syncNavigation no longer calls the core's notifyNavigation() after a route change",
        file: 'src/navigation.ts',
        edits: [{ find: 'if (!failure) notifyNavigation();', replace: 'void failure;' }],
        check: vitest('src/navigation-contract.test.ts'),
    },
    {
        id: 'M27',
        rules: 'MSG-5',
        what: 'useServerMessage stops depending on useT(), so a mounted list never re-renders on a catalog change',
        file: 'src/server-message.ts',
        edits: [{ find: '        void t.value;\n', replace: '' }],
        check: vitest('src/server-message.test.ts'),
    },
    {
        id: 'M28',
        rules: 'MSG-5, MSG-6',
        what: "useServerMessage drops the caller's category",
        file: 'src/server-message.ts',
        edits: [{ find: 'renderServerMessage(entry, category)', replace: 'renderServerMessage(entry)' }],
        check: vitest('src/server-message.test.ts'),
    },
    {
        id: 'M29',
        rules: 'MSG-5',
        what: "useServerMessage hands the core the entry's message as its template",
        file: 'src/server-message.ts',
        edits: [
            {
                find: 'renderServerMessage(entry, category)',
                replace: 'renderServerMessage({ ...entry, template: entry.message }, category)',
            },
        ],
        check: vitest('src/server-message.test.ts'),
    },
    {
        id: 'M30',
        rules: 'MIG-1..8 (pass-through)',
        what: "the init override drops the app's legacyKeys on the way to the core",
        file: 'src/index.ts',
        edits: [
            {
                find: 'writeGrant: refToWriteGrant(config.writeGrant),',
                replace: 'writeGrant: refToWriteGrant(config.writeGrant),\n            legacyKeys: undefined,',
            },
        ],
        check: vitest('src/legacy-keys-passthrough.test.ts'),
    },
    {
        id: 'M31',
        rules: 'MIG-7 (pass-through)',
        what: "the init override strips each legacy file's format, so every file reads as plain",
        file: 'src/index.ts',
        edits: [
            {
                find: 'writeGrant: refToWriteGrant(config.writeGrant),',
                replace:
                    'writeGrant: refToWriteGrant(config.writeGrant),\n            legacyKeys: config.legacyKeys?.map(({ format: _f, ...f }) => f),',
            },
        ],
        check: vitest('src/legacy-keys-passthrough.test.ts'),
    },
    {
        id: 'M32',
        rules: 'SNAP-2, SNAP-3 (pass-through)',
        what: "the proxy hides the core's loadSnapshot",
        file: 'src/index.ts',
        edits: [
            {
                find: 'const value = Reflect.get(target, prop, target);',
                replace:
                    "if (prop === 'loadSnapshot') return undefined;\n        const value = Reflect.get(target, prop, target);",
            },
        ],
        check: vitest('src/snapshot-passthrough.test.ts'),
    },
    {
        id: 'M33',
        rules: 'SRV-2 (subscription leak)',
        what: 'useSignal subscribes during a server render again, so every request leaves listeners on the core signals',
        file: 'src/adapters.ts',
        edits: [{ find: "    if (typeof window === 'undefined') return value;\n", replace: '' }],
        check: vitest('src/ssr-subscriptions.test.ts'),
    },
    {
        id: 'M34',
        rules: 'SRV-7 (the spec mutation)',
        what: 'the harness renders every request through one shared request scope',
        file: 'src/ssr-scope.test.ts',
        edits: [
            {
                find: 'open: (locale, catalog) => createRequestScope({ locale, catalog: catalog as never }),',
                replace:
                    'open: (locale, catalog) => ((globalThis as Record<string, unknown>).__lsOneScope ??= createRequestScope({ locale, catalog: catalog as never })),',
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M35',
        rules: 'SRV-7, SRV-3 (the Nuxt path)',
        what: 'the composables ignore a scope provided to the app and read only the async context',
        file: 'src/composables.ts',
        edits: [
            {
                find: 'return provided ?? currentRequestScope() ?? null;',
                replace: 'void provided;\n    return currentRequestScope() ?? null;',
            },
        ],
        check: vitest('src/ssr-scope.test.ts', 'src/ssr-scope-contract.test.ts'),
    },
    {
        id: 'M36',
        rules: 'SRV-2',
        what: "useCurrentLocale reads the process-wide signal on the server, not the request's scope",
        file: 'src/composables.ts',
        edits: [
            {
                find: 'return scope ? shallowRef(scope.locale) : useSignal(currentlyLoadedLocale);',
                replace: 'void scope;\n    return useSignal(currentlyLoadedLocale);',
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M37',
        rules: 'SRV-7 (the enter() wiring trap)',
        what: "the request's scope.enter() moves into a helper the request awaits, so the render never sees the scope",
        file: 'src/ssr-scope.test.ts',
        edits: [
            {
                find: [
                    '            const scope = await createRequestScope({ locale, catalog: CATALOGS[locale] as never });',
                    '            scope.enter();',
                ].join('\n'),
                replace: [
                    '            await (async function helper() {',
                    '                const scope = await createRequestScope({ locale, catalog: CATALOGS[locale] as never });',
                    '                scope.enter();',
                    '            })();',
                ].join('\n'),
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M38',
        rules: 'SRV-1, SRV-5',
        what: 'the translated tree is rebuilt without the source back-reference, so a moved element loses its handler and ref',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: 'const original = node.source === undefined ? undefined : elements[node.source];',
                replace: 'const original = elements.length < 0 ? elements[0] : undefined;',
            },
        ],
        check: vitest('src/block-ssr.test.ts', 'src/block-vnodes.test.ts'),
    },
    {
        id: 'M39',
        rules: 'MARK-3',
        what: "the app's custom_id is handed to the core as an adopted stamp, so an unknown block never registers under it",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '...(props.custom_id ? { id: props.custom_id } : {}),',
                replace: '...(props.custom_id ? { customId: props.custom_id } : {}),',
            },
        ],
        check: vitest('src/resolved-contract.test.ts'),
    },
    {
        id: 'M40',
        rules: 'SRV-5 (the fallback)',
        what: 'a component in the slot is treated as convertible instead of falling back',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: "if (typeof vnode.type !== 'string') return void (failure ??= 'component');",
                replace: "if (typeof vnode.type !== 'string') return;",
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M42',
        rules: 'VAR-6',
        what: "the transform rewrites each host as Vue reaches it instead of the whole tree at the root, so the server compiler's slot copy keeps the value",
        file: 'src/compiler.ts',
        edits: [
            {
                find: '    if (root.type !== ROOT) return;',
                replace: "    if (root.type !== ELEMENT || !HOSTS.has(root.tag ?? '')) return;",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M43',
        rules: 'VAR-7',
        what: 'compiled dynamic text is no longer detected, so a per-user value is registered',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '    return vnode.patchFlag > 0 && (vnode.patchFlag & PATCH_TEXT) !== 0;',
                replace: '    return vnode.patchFlag < 0 && (vnode.patchFlag & PATCH_TEXT) !== 0;',
            },
        ],
        check: vitest('src/compiler.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M44',
        rules: 'VAR-2',
        what: "a member chain is handed to the core's naming as one identifier, so user.name is named user_name",
        file: 'src/compiler.ts',
        edits: [
            {
                find: '        return segments.length === 1 ? { identifier: segments[0]! } : { member: segments };',
                replace: "        return { identifier: segments.join('_') };",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M45',
        rules: 'VAR-6',
        what: 't() calls in template interpolations are no longer rewritten',
        file: 'src/compiler.ts',
        edits: [
            {
                find: '    if (node.type === INTERPOLATION) fix(node.content as AstNode);',
                replace: '    if (node.type === -1) fix(node.content as AstNode);',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M46',
        rules: 'VAR-7',
        what: 'a translatable attribute bound to a value is no longer detected',
        file: 'src/block-vnodes.ts',
        edits: [{ find: '    if (vnode.patchFlag & PATCH_PROPS)\n', replace: '    if (vnode.patchFlag & 0)\n' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M47',
        rules: 'SRV-3, SRV-4',
        what: 'a block rendered inside a server request scope is not registered there, so the server never collects it',
        file: 'src/components/Translate.ts',
        edits: [{ find: '                      if (!unregistered) registerBlock(nodes, options());\n', replace: '' }],
        check: vitest('src/handoff-contract.test.ts'),
    },
    {
        id: 'M48',
        rules: 'VAR-3 (pass-through)',
        what: 'a value marker comment in a slot is dropped like any other comment, so the core never sees it',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: 'return /^(ls:[a-z][a-z0-9_]*|\\/ls)$/.test(text) ? [{ comment: text }] : [];',
                replace: 'return /^(ls-never:[a-z][a-z0-9_]*|\\/ls)$/.test(text) ? [{ comment: text }] : [];',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M49',
        rules: 'VAR-6',
        what: 'a rewritten t() expression keeps the parse Vue made of the original text, so an inlined <script setup> or server build emits broken code',
        file: 'src/compiler.ts',
        edits: [{ find: '        exp.ast = undefined;\n', replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M50',
        rules: 'SRV-1, SRV-7',
        what: '<Translate> renders over the async-context scope only, so a scope provided to the app (Nuxt) is ignored and the process catalog serves',
        file: 'src/components/Translate.ts',
        edits: [{ find: '            const rendered = scope\n', replace: '            const rendered = false\n' }],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M51',
        rules: 'VAR-1, VAR-7',
        what: '<Translate> registers a block holding a compiled variable, so each user registers a phrase of their own',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '            unregistered = converted.variable || converted.excluded;\n            if (unregistered) warnUnregistered',
                replace: '            unregistered = false;\n            if (unregistered) warnUnregistered',
            },
        ],
        check: vitest('src/variables-contract.test.ts', 'src/compiler.test.ts'),
    },
    {
        id: 'M52',
        rules: 'VAR-7',
        what: 'a compiled variable falls back like a component, served as written instead of rendered from the catalog',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            if (isDynamicText(vnode) || hasDynamicTranslatableAttribute(vnode)) dynamic(here);\n',
                replace:
                    "            if (isDynamicText(vnode) || hasDynamicTranslatableAttribute(vnode)) return void (failure = 'component');\n",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M53',
        rules: 'VAR-7 (raw HTML)',
        what: 'the slot walk stops at the first fallback, so a variable after a v-html element goes unseen',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: "            if (child === null || child === undefined || typeof child === 'boolean') return;\n",
                replace:
                    "            if (failure) return;\n            if (child === null || child === undefined || typeof child === 'boolean') return;\n",
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M54',
        rules: 'VAR-1, VAR-7 (raw HTML)',
        what: 'a block mixing v-html with a compiled variable falls back to the DOM class, which registers the per-user text',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '                unregistered = converted.variable || converted.excluded;\n',
                replace: '                unregistered = false;\n',
            },
        ],
        check: vitest('src/variables-contract.test.ts'),
    },
    {
        id: 'M55',
        rules: 'BIND-1',
        what: "refToLocaleSource's watcher belongs to the scope that subscribed it, so the SDK stops following the ref when the component that called init() unmounts",
        file: 'src/adapters.ts',
        edits: [
            {
                find: '            const scope = effectScope(true);\n',
                replace: '            const scope = effectScope();\n',
            },
        ],
        check: vitest('src/adapters.test.ts'),
    },
    {
        id: 'M56',
        rules: 'BIND-1, SRV-1',
        what: '<Translate> keeps the path and the registration it had at mount, whatever its slot becomes',
        file: 'src/components/Translate.ts',
        edits: [{ find: '        onUpdated(sync);\n', replace: '' }],
        check: vitest('src/block-modes.test.ts', 'src/block-updates-contract.test.ts'),
    },
    {
        id: 'M57',
        rules: 'BIND-1',
        what: '<Phrase> keeps the registration it had at mount, whatever its slot becomes',
        file: 'src/components/Phrase.ts',
        edits: [{ find: '        onUpdated(sync);\n', replace: '' }],
        check: vitest('src/block-updates-contract.test.ts'),
    },
    {
        id: 'M58',
        rules: 'BIND-1',
        what: '<Translate> moves between paths after an update but never registers a tree whose content changed',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '                if (tree && JSON.stringify(tree) !== registered) return register();\n',
                replace: '',
            },
        ],
        check: vitest('src/block-updates-contract.test.ts'),
    },
    {
        id: 'M59',
        rules: 'MSG-5, SRV-7',
        what: "useServerMessage renders outside the request scope, so a scope provided to the app (the Nuxt path) serves the process's catalog",
        file: 'src/server-message.ts',
        edits: [
            {
                find: '            return scope ? scope.run(render) : render();\n',
                replace: '            return render();\n',
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M60',
        rules: 'FRM-6, SRV-7',
        what: "localeHeaders() is the core's alone, so in a scope provided to the app it names the process's locale",
        file: 'src/composables.ts',
        edits: [
            {
                find: '    return scope ? scope.run(coreLocaleHeaders) : coreLocaleHeaders();\n',
                replace: '    return coreLocaleHeaders();\n',
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M61',
        rules: 'SRV-2, SRV-7',
        what: "the provided scope is read only inside a component, so code Nuxt runs in the app's context reads the process",
        file: 'src/composables.ts',
        edits: [
            {
                find: '    const provided = hasInjectionContext() ? inject<RequestScope | null>(REQUEST_SCOPE_KEY, null) : null;\n',
                replace:
                    '    const provided = getCurrentInstance() ? inject<RequestScope | null>(REQUEST_SCOPE_KEY, null) : null;\n',
            },
        ],
        check: vitest('src/ssr-scope.test.ts'),
    },
    {
        id: 'M62',
        rules: 'GATE-10, SRV-1',
        what: "<Phrase> drops what the core set on the phrase host, so a translation is served unmarked and an enclosing block's DOM class registers it as source",
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: "            return h(props.tag, { ref: host, ...element?.attrs, [PHRASE_MARKER_ATTR]: '' }, [\n",
                replace: "            return h(props.tag, { ref: host, [PHRASE_MARKER_ATTR]: '' }, [\n",
            },
        ],
        check: vitest('src/resolved-contract.test.ts', 'src/ssr-scope.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M63',
        rules: 'HINT-13',
        what: '<Translate> registers while <KeepAlive> holds it out of the page',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '            if (!host.value?.isConnected || !tree) return;\n',
                replace: '            if (!host.value || !tree) return;\n',
            },
        ],
        check: vitest('src/navigation-contract.test.ts', 'src/block-updates-contract.test.ts'),
    },
    {
        id: 'M64',
        rules: 'HINT-13',
        what: '<Phrase> registers while <KeepAlive> holds it out of the page',
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: '            if (!host.value?.isConnected || !tree) return;\n',
                replace: '            if (!host.value || !tree) return;\n',
            },
        ],
        check: vitest('src/navigation-contract.test.ts', 'src/block-updates-contract.test.ts'),
    },
    {
        id: 'M65',
        rules: 'BIND-1',
        what: '<Translate> does not register when <KeepAlive> brings it back, so content that changed while it was cached is never registered',
        file: 'src/components/Translate.ts',
        edits: [{ find: '        onActivated(register);\n', replace: '' }],
        check: vitest('src/block-updates-contract.test.ts'),
    },
    {
        id: 'M66',
        rules: 'BIND-1',
        what: '<Phrase> does not register when <KeepAlive> brings it back',
        file: 'src/components/Phrase.ts',
        edits: [{ find: '        onActivated(register);\n', replace: '' }],
        check: vitest('src/block-updates-contract.test.ts'),
    },
    {
        id: 'M67',
        rules: 'VAR-6',
        what: 'the rewritten t() reads any non-literal second argument as params, so a category held in a variable is lost',
        file: 'src/compiler.ts',
        edits: [
            {
                find: "            args = `${JSON.stringify(phrase)}, ...((p, a) => (typeof a === 'object' && !(a && Object.getOwnPropertySymbols(a).some((s) => s.constructor.keyFor(s) === 'langsys.category' && a[s] === true)) ? [{ ...p, ...a }] : [a, p]))(${params}, ${others[0]})`;\n",
                replace: '            args = `${JSON.stringify(phrase)}, { ...${params}, ...(${others[0]}) }`;\n',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M68',
        rules: 'SRV-1',
        what: "translated attributes are laid over as the core spells them, lowercased, so an SVG's camelCase attributes are served twice",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '        const clone = cloneVNode(original, changedAttrs(original, node.attrs), false);\n',
                replace: '        const clone = cloneVNode(original, node.attrs ?? {}, false);\n',
            },
        ],
        check: vitest('src/block-ssr.test.ts'),
    },
    {
        id: 'M69',
        rules: 'GATE-8, BIND-1',
        what: 'useWriteEnabled reads through once the first caller has handed over, so a subtree that hydrates late under <Suspense> mismatches',
        file: 'src/composables.ts',
        edits: [
            {
                find: '    const hydrating = Boolean(instance && !instance.isMounted && instance.vnode.el);\n',
                replace: '    const hydrating = false;\n',
            },
        ],
        check: vitest('src/rendered.test.ts'),
    },
    {
        id: 'M70',
        rules: 'GATE-8, BIND-1',
        what: 'useWriteEnabled defers in every component after the handover, so a component mounted later flashes "not known yet"',
        file: 'src/composables.ts',
        edits: [
            {
                find: '    const hydrating = Boolean(instance && !instance.isMounted && instance.vnode.el);\n',
                replace: '    const hydrating = Boolean(instance);\n',
            },
        ],
        check: vitest('src/rendered.test.ts'),
    },
    {
        id: 'M71',
        rules: 'WIRE-4',
        what: "<Translate> floats its registration, so under requireCredentials the failure never reaches the app's errorHandler",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '            return registerBlock(tree, {\n                ...options(),\n',
                replace: '            registerBlock(tree, {\n                ...options(),\n',
            },
        ],
        check: vitest('src/require-credentials.test.ts'),
    },
    {
        id: 'M72',
        rules: 'WIRE-4',
        what: "<Phrase> floats its registration, so under requireCredentials the failure never reaches the app's errorHandler",
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: '            return registerBlock(tree, {\n                category: unit.value.category,\n',
                replace: '            registerBlock(tree, {\n                category: unit.value.category,\n',
            },
        ],
        check: vitest('src/require-credentials.test.ts'),
    },
    {
        id: 'M73',
        rules: 'SRV-3, SRV-7',
        what: '<Translate> registers on a server before entering the scope it renders in, so a scope provided to the app holds nothing',
        file: 'src/components/Translate.ts',
        edits: [
            { find: '                      if (!unregistered) registerBlock(nodes, options());\n', replace: '' },
            {
                find: '            const rendered = scope\n',
                replace:
                    '            if (scope && !unregistered) registerBlock(nodes, options());\n            const rendered = scope\n',
            },
        ],
        check: vitest('src/ssr-register.test.ts'),
    },
    {
        id: 'M74',
        rules: 'SRV-3, SRV-7',
        what: '<Phrase> registers on a server before entering the scope it renders in, so a scope provided to the app holds nothing',
        file: 'src/components/Phrase.ts',
        edits: [
            { find: '                          if (!unregistered) registerBlock(phrase, opts);\n', replace: '' },
            {
                find: '            const [rendered] = (\n',
                replace:
                    '            if (scope && !unregistered) registerBlock(phrase, opts);\n            const [rendered] = (\n',
            },
        ],
        check: vitest('src/ssr-register.test.ts'),
    },
    {
        id: 'M75',
        rules: 'VAR-2',
        what: 'repeated expressions are merged by source text before the core names them, so an unnameable value repeated is one placeholder',
        file: 'src/compiler.ts',
        edits: [
            {
                find: '    const sources = expressions.map((e) => e.trim());\n',
                replace: '    const sources = [...new Set(expressions.map((e) => e.trim()))];\n',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M76',
        rules: 'VAR-1, VAR-7, WIRE-4',
        what: '<Translate> hands the core a block holding a compiled variable to register, not as a read, so each user registers their own text and requireCredentials rejects it',
        file: 'src/components/Translate.ts',
        edits: [{ find: '                ...(unregistered ? { register: false } : {}),\n', replace: '' }],
        check: vitest('src/variables-contract.test.ts', 'src/require-credentials.test.ts'),
    },
    {
        id: 'M77',
        rules: 'VAR-7, BIND-1',
        what: "a translated clone keeps the compiler's patch flags, so a block holding a compiled variable shows [object Object] after a catalog update",
        file: 'src/block-vnodes.ts',
        edits: [{ find: '        clone.patchFlag = BAIL;\n', replace: '' }],
        check: vitest('src/block-modes.test.ts'),
    },
    {
        id: 'M78',
        rules: 'VAR-2',
        what: 'a call whose callee cannot be spelled is read as an unnameable expression, so getA()(n) is named value instead of n',
        file: 'src/compiler.ts',
        edits: [
            {
                find: '        if (args && (spelled || isPostfix(call.callee)))\n',
                replace: '        if (args && spelled)\n',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M79',
        rules: 'TOK-1, VAR-1',
        what: "<DontTranslate> is read as a component, so a block holding one falls back to the DOM class and stores the first user's value",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            if (vnode.type === DontTranslate) {\n',
                replace: '            if (vnode.type === DontTranslate && false) {\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M80',
        rules: 'TOK-1, VAR-7',
        what: 'a compiled value inside an excluded element is counted as a bare variable, so a <Phrase> without the transform registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '        if (!inExcluded) variable = true;\n        else if (!inPhrase) excluded = true;\n',
                replace: '        variable = true;\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M81',
        rules: 'TOK-1, VAR-6',
        what: 'the transform rewrites a value inside an excluded element into a placeholder, so the page shows %email%',
        file: 'src/compiler.ts',
        edits: [
            { find: "    if (DONT_TRANSLATE.has(node.tag ?? '')) return 'author';\n", replace: '' },
            { find: "    return excluded ? 'author' : outer;\n", replace: '    return outer;\n' },
        ],
        check: vitest('src/compiler.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M82',
        rules: 'VAR-1, TOK-1',
        what: "<Translate> ignores a compiled value inside an excluded element, so without the transform its content stores the user's value",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '            // content keeps excluded text as written, so the block would store it (VAR-1).\n            unregistered = converted.variable || converted.excluded;\n',
                replace:
                    '            // content keeps excluded text as written, so the block would store it (VAR-1).\n            unregistered = converted.variable;\n',
            },
        ],
        check: vitest('src/variables-contract.test.ts'),
    },
    {
        id: 'M83',
        rules: 'VAR-3, VAR-7',
        what: 'a compiled value inside a value marker is counted as a variable, so a block whose value the transform marked registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [{ find: '        if (inMarker) return;\n', replace: '' }],
        check: vitest('src/compiler.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M84',
        rules: 'WIRE-4, BIND-4',
        what: 'the init override turns requireCredentials on by default, so an app with no credentials throws from t() as it boots',
        file: 'src/index.ts',
        edits: [
            {
                find: '            writeGrant: refToWriteGrant(config.writeGrant),\n',
                replace:
                    '            writeGrant: refToWriteGrant(config.writeGrant),\n            requireCredentials: config.requireCredentials ?? true,\n',
            },
        ],
        check: vitest('src/unconfigured.test.ts'),
    },
    {
        id: 'M85',
        rules: 'WIRE-4, BIND-4',
        what: 'the init override drops requireCredentials, so the exception never surfaces at first use',
        file: 'src/index.ts',
        edits: [
            {
                find: '            writeGrant: refToWriteGrant(config.writeGrant),\n',
                replace:
                    '            writeGrant: refToWriteGrant(config.writeGrant),\n            requireCredentials: undefined,\n',
            },
        ],
        check: vitest('src/require-credentials.test.ts'),
    },
    {
        id: 'M86',
        rules: 'GATE-8, BIND-1',
        what: 'a component Vue is hydrating adopts the live value on the handover, not once it has hydrated, so an async setup that calls useWriteEnabled() before it awaits mismatches',
        file: 'src/composables.ts',
        edits: [{ find: '    let hydrated = !hydrating;\n', replace: '    let hydrated = true;\n' }],
        check: vitest('src/rendered.test.ts'),
    },
    {
        id: 'M87',
        rules: 'TOK-1, BIND-1',
        what: "a <DontTranslate> renders its own slot instead of the core's content for it, so a phrase's params stay unfilled inside it and a teleport it holds renders twice",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            clone.children = { default: () => children };\n',
                replace: '            clone.children = original.children;\n',
            },
        ],
        check: vitest('src/block-ssr.test.ts'),
    },
    {
        id: 'M88',
        rules: 'TOK-1, VAR-6',
        what: "the transform puts the marker's <span> inside SVG, where it does not render",
        file: 'src/compiler.ts',
        edits: [{ find: "    if (node.ns) return 'code';\n", replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M89',
        rules: 'TOK-1, VAR-6',
        what: 'the transform ignores a bound translate, so a value it excludes at run time is shown as %email%',
        file: 'src/compiler.ts',
        edits: [{ find: "    if (bindsExclusion) return 'code';\n", replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M90',
        rules: 'VAR-1, VAR-3, VAR-7',
        what: 'any element carrying data-ls-param is taken as a marker, so a value inside one the core does not read is registered per user',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '                inMarker: within.inMarker || (VAR_PARAM_ATTR in props && isValueMarker(vnode)),\n',
                replace: '                inMarker: within.inMarker || VAR_PARAM_ATTR in props,\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M91',
        rules: 'MARK-4, VAR-1',
        what: 'a nested <Phrase> is read as a component, so a <Translate> holding one and a value falls back and registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            if (vnode.type === Phrase) {\n',
                replace: '            if (vnode.type === Phrase && false) {\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M92',
        rules: 'MARK-4, VAR-6',
        what: 'a nested <Phrase> stops the transform, so the block around it keeps its compiled value and registers nothing',
        file: 'src/compiler.ts',
        edits: [
            {
                find: "        if (c.tagType === COMPONENT && !DONT_TRANSLATE.has(c.tag ?? '') && !isNestedPhrase(c)) return 'component';\n",
                replace:
                    "        if (c.tagType === COMPONENT && !DONT_TRANSLATE.has(c.tag ?? '')) return 'component';\n",
            },
        ],
        check: vitest('src/compiler.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M93',
        rules: 'VAR-2, MARK-4',
        what: "the block's rewrite names a nested <Phrase>'s values in the block's space, so the phrase loses its own params",
        file: 'src/compiler.ts',
        edits: [
            {
                find: '            else if (c.type === ELEMENT && !isNestedPhrase(c)) collect(c.children, within(bound, c));\n',
                replace: '            else if (c.type === ELEMENT) collect(c.children, within(bound, c));\n',
            },
            {
                find: '            if (c.type === ELEMENT && !isNestedPhrase(c)) c.children = rewrite(c.children, within(bound, c));\n',
                replace: '            if (c.type === ELEMENT) c.children = rewrite(c.children, within(bound, c));\n',
            },
        ],
        check: vitest('src/compiler.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M94',
        rules: 'MARK-4, BIND-1',
        what: "a nested <Phrase> is rebuilt from the block's translated copy instead of rendering itself",
        file: 'src/block-vnodes.ts',
        edits: [{ find: '        if (original?.type === Phrase) return cloneVNode(original);\n', replace: '' }],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M95',
        rules: 'MARK-4',
        what: "a nested <Phrase>'s node carries no category, so the block records its phrase under the block's category too",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '              [CATEGORY_MARKER_ATTR]: own.category,\n',
                replace: '',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/variables-contract.test.ts'),
    },
    {
        id: 'M96',
        rules: 'MARK-4, BIND-1',
        what: 'a teleport inside a nested <Phrase> is collected by the block too, so it renders twice',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            if (vnode.type === Teleport) return void (at.inPhrase ? undefined : teleports.push(vnode));\n',
                replace: '            if (vnode.type === Teleport) return void teleports.push(vnode);\n',
            },
        ],
        check: vitest('src/block-ssr.test.ts'),
    },
    {
        id: 'M97',
        rules: 'TOK-1, MARK-4',
        what: 'a value excluded inside a nested <Phrase> counts against the block, which then registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [{ find: '        else if (!inPhrase) excluded = true;\n', replace: '        else excluded = true;\n' }],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M98',
        rules: 'SRV-2',
        what: "renderInRequestScope drops the scope's credentials, so a request's render sends under the module-wide key",
        file: 'src/server.ts',
        edits: [
            {
                find: '    const scope = await createRequestScope(options);\n',
                replace: '    const scope = await createRequestScope({ ...options, credentials: undefined });\n',
            },
        ],
        check: vitest('src/ssr-credentials-contract.test.ts'),
    },
    {
        id: 'M99',
        rules: 'GATE-8, BIND-1',
        what: 'useWriteEnabled takes a call from a hook after mount for a hydrating component, which waits for a mount that has passed and never shows the real value',
        file: 'src/composables.ts',
        edits: [
            {
                find: '    const hydrating = Boolean(instance && !instance.isMounted && instance.vnode.el);\n',
                replace: '    const hydrating = Boolean(instance && instance.vnode.el);\n',
            },
        ],
        check: vitest('src/rendered.test.ts'),
    },
    {
        id: 'M100',
        rules: 'TOK-1, VAR-6',
        what: 'the transform ignores an exclusion bound through an object or a dynamic argument, so a value it excludes at run time is shown as %email%',
        file: 'src/compiler.ts',
        edits: [
            {
                find: "            (!p.arg?.isStatic || ['translate', 'data-notrans'].includes(p.arg.content ?? ''))\n",
                replace: "            ['translate', 'data-notrans'].includes(p.arg?.content ?? '')\n",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M101',
        rules: 'VAR-3, VAR-7',
        what: 'isValueMarker asks the core about a comment the block never sends, so a marker beside an inactive v-if is read as a variable and the block registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            if (child.type === Comment) return commentNodes(child);\n',
                replace:
                    "            if (child.type === Comment) return [{ comment: String(child.children ?? '') }];\n",
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M102',
        rules: 'TOK-1, VAR-6',
        what: "the transform puts the marker's <span> inside an element that holds text only, where a textarea shows it as text and an option drops it",
        file: 'src/compiler.ts',
        edits: [{ find: "    if (TEXT_ONLY.has((node.tag ?? '').toLowerCase())) return 'code';\n", replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M103',
        rules: 'TOK-1, MARK-4',
        what: 'a <DontTranslate> or nested <Phrase> given its children by h() is read through its slot alone, so the block renders it empty',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: "    if (typeof children === 'string') return [children];\n    if (Array.isArray(children)) return children as VNodeArrayChildren;\n",
                replace: '',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/block-ssr.test.ts'),
    },
    {
        id: 'M104',
        rules: 'VAR-1, MARK-4',
        what: "a translatable attribute bound on a nested <Phrase> is not the block's exclusion, so the block stores the value in its content",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '                if (hasDynamicTranslatableAttribute(vnode)) dynamic({ ...at, inExcluded: true });\n                const params',
                replace: '                const params',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M105',
        rules: 'VAR-3, VAR-7',
        what: 'isValueMarker asks the core about a bare data-ls-param as the name "true", while the block sends true, which names nothing',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '    const name = treeAttribute(attributesOf(vnode)[VAR_PARAM_ATTR]);\n',
                replace: "    const name = String(attributesOf(vnode)[VAR_PARAM_ATTR] ?? '');\n",
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M106',
        rules: 'VAR-3, VAR-7',
        what: 'isValueMarker counts a teleport inside a marker as an element, while the block sets it aside, so the block registers nothing',
        file: 'src/block-vnodes.ts',
        edits: [{ find: '            if (child.type === Teleport) return [];\n', replace: '' }],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M107',
        rules: 'MARK-4, VAR-6',
        what: 'the transform skips what a nested <Phrase> holds, so a blocker there leaves the block rewritten and it falls back showing %name%',
        file: 'src/compiler.ts',
        edits: [
            {
                find: "        if (c.tagType === COMPONENT && !DONT_TRANSLATE.has(c.tag ?? '') && !isNestedPhrase(c)) return 'component';\n",
                replace:
                    "        if (isNestedPhrase(c)) continue;\n        if (c.tagType === COMPONENT && !DONT_TRANSLATE.has(c.tag ?? '')) return 'component';\n",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M108',
        rules: 'MARK-4, VAR-6',
        what: "a conditional or a list inside a nested <Phrase> holds the block's rewrite back, though the slot walk drops an inactive branch and enters a list, so the block registers nothing",
        file: 'src/compiler.ts',
        edits: [
            {
                find: '        const blocking = inPhrase ? WALK_STOPPING_DIRECTIVES : BLOCKING_DIRECTIVES;\n',
                replace: '        const blocking = BLOCKING_DIRECTIVES;\n',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M109',
        rules: 'VAR-6, VAR-7',
        what: 'an element that sets innerHTML or textContent does not hold the block back as v-html does, so the block is rewritten, falls back at run time and shows %name%',
        file: 'src/compiler.ts',
        edits: [{ find: '        if (raw) return propName(raw)!;\n', replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M110',
        rules: 'VAR-6, VAR-7',
        what: 'a static innerHTML or textContent attribute does not hold the block back, though Vue sets it as the property and the slot walk falls back',
        file: 'src/compiler.ts',
        edits: [{ find: '    if (p.type === ATTRIBUTE) return p.name;\n', replace: '' }],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M111',
        rules: 'VAR-6, VAR-7',
        what: 'a binding is read without its .camel modifier, so :text-content.camel, which sets textContent, does not hold the block back',
        file: 'src/compiler.ts',
        edits: [
            {
                find: "    return camel ? (p.arg.content ?? '').replace(/-(\\w)/g, (_, c: string) => c.toUpperCase()) : p.arg.content;\n",
                replace: '    return p.arg.content;\n',
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M112',
        rules: 'VAR-7, BIND-1',
        what: "the slot walk reads an element's props under the client build's keys (.innerHTML, ^title), so a server render and its hydration take different paths",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            const props = attributesOf(vnode);\n',
                replace: '            const props = vnode.props ?? {};\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M113',
        rules: 'VAR-1, VAR-7',
        what: 'a translatable attribute bound with .prop or .attr is not read as dynamic, so the block stores the value in its content',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '            TRANSLATABLE.has(attributeName(name))\n',
                replace: '            TRANSLATABLE.has(name)\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M114',
        rules: 'SRV-1, BIND-1',
        what: "a translated attribute is laid over under its plain name beside the vnode's .prop or .attr key, so the element carries both",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '    const own = new Map(Object.keys(props).map((name) => [attributeName(name).toLowerCase(), name]));\n',
                replace: '    const own = new Map(Object.keys(props).map((name) => [name.toLowerCase(), name]));\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    {
        id: 'M115',
        rules: 'ICU-7',
        what: 'an ICU plural planted in a phrase of the playground',
        file: 'example/App.vue',
        edits: [
            {
                find: "        <h1>{{ t('Welcome to the Langsys + Vue demo', 'Demo') }}</h1>\n",
                replace:
                    "        <h1>{{ t('{count, plural, one {# visitor} other {# visitors}} welcome', 'Demo', { count: 2 }) }}</h1>\n",
            },
        ],
        check: vitest('src/docs-icu7.test.ts'),
    },
    {
        id: 'M116',
        rules: 'MOVE-4',
        what: 'a unit nested in a block takes nothing from it, so one naming no category stays behind when the block moves',
        file: 'src/components/unit-category.ts',
        edits: [
            {
                find: '    if (named.category !== undefined || !outer)\n',
                replace: '    if (named.category !== undefined || !outer || true)\n',
            },
        ],
        check: vitest('src/move-nested.test.ts'),
    },
    {
        id: 'M117',
        rules: 'MOVE-4, MARK-4',
        what: "the block's tree marks a nested <Phrase> that names no category with '', so the core's walk keeps it out of the block's move",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '    const named = category !== undefined || (previous !== undefined && previous !== null);\n',
                replace: '    const named = true;\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts', 'src/move-nested.test.ts'),
    },
    {
        id: 'M118',
        rules: 'MOVE-4',
        what: "a nested unit naming a previous category of its own but no category takes the block's previous category instead",
        file: 'src/components/unit-category.ts',
        edits: [
            {
                find: '    return { category: outer.category, previousCategory: named.previousCategory ?? outer.previousCategory };\n',
                replace: '    return { category: outer.category, previousCategory: outer.previousCategory };\n',
            },
        ],
        check: vitest('src/move-nested.test.ts'),
    },
    {
        id: 'M119',
        rules: 'MOVE-4',
        what: 'a nested unit naming category="" is taken for one naming none, and moves with the block',
        file: 'src/components/unit-category.ts',
        edits: [
            {
                find: '    if (named.category !== undefined || !outer)\n',
                replace: '    if (named.category || !outer)\n',
            },
        ],
        check: vitest('src/move-nested.test.ts'),
    },
    {
        id: 'M120',
        rules: 'MSG-5, MSG-6',
        what: "the init override drops messagesPreviousCategory, so a renamed messages category's templates show the server's message",
        file: 'src/index.ts',
        edits: [
            {
                find: '            ...config,\n            writeGrant: refToWriteGrant(config.writeGrant),\n',
                replace:
                    '            ...config,\n            messagesPreviousCategory: undefined,\n            writeGrant: refToWriteGrant(config.writeGrant),\n',
            },
        ],
        check: vitest('src/messages-previous-category.test.ts'),
    },
    {
        id: 'M121',
        rules: 'MOVE-1, MOVE-4',
        what: '<Translate> hands the core no previous category, so a moved block renders source and registers as new content',
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '            return previousCategory === undefined || previousCategory === null ? {} : { previousCategory };\n',
                replace: '            return {};\n',
            },
        ],
        check: vitest('src/category-move.test.ts'),
    },
    {
        id: 'M122',
        rules: 'MOVE-1, MOVE-4',
        what: '<Phrase> hands the core no previous category, so a moved phrase renders source and registers as new content',
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: '            return previousCategory === undefined || previousCategory === null ? {} : { previousCategory };\n',
                replace: '            return {};\n',
            },
        ],
        check: vitest('src/category-move.test.ts'),
    },
    {
        id: 'M123',
        rules: 'MOVE-1',
        what: 'the rewritten t() reads an inCategory() ref decided at run time as params, so the phrase registers with no category',
        file: 'src/compiler.ts',
        edits: [
            {
                find: " && !(a && Object.getOwnPropertySymbols(a).some((s) => s.constructor.keyFor(s) === 'langsys.category' && a[s] === true))",
                replace: '',
            },
        ],
        check: vitest('src/category-move.test.ts'),
    },
    {
        id: 'M124',
        rules: 'MOVE-2, MOVE-4',
        what: "a nested <Phrase>'s own previous category is not marked on the block's tree, so the core's walk reads the phrase as unmoved",
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '                  : { [PREVIOUS_CATEGORY_MARKER_ATTR]: own.previousCategory }),\n',
                replace: '                  : {}),\n',
            },
        ],
        check: vitest('src/category-move.test.ts'),
    },
    {
        id: 'M125',
        rules: 'SRV-7',
        what: 'a hydrated <Translate> hands the core an empty tree, so the client registers the block the server rendered with no content',
        file: 'src/components/Translate.ts',
        edits: [{ find: 'return registerBlock(tree, {', replace: 'return registerBlock([], {' }],
        check: vitest('src/client-registers-contract.test.ts'),
    },
    {
        id: 'M126',
        rules: 'REF-1',
        what: "the proxy answers getCountries with a read of its own instead of the core's held list",
        file: 'src/index.ts',
        edits: [
            {
                find: '    LangsysApp as _LangsysApp,\n',
                replace: '    LangsysApp as _LangsysApp,\n    LangsysAppAPI as _OwnReads,\n',
            },
            {
                find: '        const value = Reflect.get(target, prop, target);\n',
                replace:
                    "        if (prop === 'getCountries')\n            return async (locale?: string) => (await _OwnReads.get(`countries/${locale ?? 'es-es'}`, {})).data;\n        const value = Reflect.get(target, prop, target);\n",
            },
        ],
        check: vitest('src/reference-lists-contract.test.ts'),
    },
    {
        id: 'M127',
        rules: 'MOVE-1',
        what: "a mounted <Translate> registers without its previous category, though it renders from it, so the API keeps the moved block's translations under the old category only",
        file: 'src/components/Translate.ts',
        edits: [
            {
                find: '                ...options(),\n                host: host.value,\n',
                replace:
                    '                ...options(),\n                previousCategory: undefined,\n                host: host.value,\n',
            },
        ],
        check: vitest('src/move-categories-contract.test.ts'),
    },
    {
        id: 'M128',
        rules: 'MOVE-1',
        what: "a mounted <Phrase> registers without its previous category, though it renders from it, so the API keeps the moved phrase's translation under the old category only",
        file: 'src/components/Phrase.ts',
        edits: [
            {
                find: '                ...moved(),\n                params: props.params,\n                host: host.value,\n',
                replace: '                params: props.params,\n                host: host.value,\n',
            },
        ],
        check: vitest('src/move-categories-contract.test.ts'),
    },
    {
        id: 'M129',
        rules: 'MOVE-1, VAR-6',
        what: "the rewritten t() finds a category ref's brand through the Symbol global, which a Vue 3.4 template reads off the component: a params object or a ref decided at run time throws",
        file: 'src/compiler.ts',
        edits: [
            {
                find: "Object.getOwnPropertySymbols(a).some((s) => s.constructor.keyFor(s) === 'langsys.category' && a[s] === true)",
                replace: "a[Symbol.for('langsys.category')] === true",
            },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M130',
        rules: 'MOVE-1',
        what: "the rewritten t() takes any symbol described 'langsys.category' for the core's registry brand, so an app's params object carrying one is read as a category",
        file: 'src/compiler.ts',
        edits: [
            { find: "s.constructor.keyFor(s) === 'langsys.category'", replace: "s.description === 'langsys.category'" },
        ],
        check: vitest('src/compiler.test.ts'),
    },
    {
        id: 'M131',
        rules: 'VAR-1, VAR-7',
        what: 'a translatable attribute bound with .prop or .attr under a dynamic argument (FULL_PROPS) is not read as dynamic, so the block stores the value in its content',
        file: 'src/block-vnodes.ts',
        edits: [
            {
                find: '        return Object.keys(vnode.props ?? {}).some((name) => TRANSLATABLE.has(attributeName(name)));\n',
                replace: '        return Object.keys(vnode.props ?? {}).some((name) => TRANSLATABLE.has(name));\n',
            },
        ],
        check: vitest('src/block-vnodes.test.ts'),
    },
    // REL-1 and REL-2: the release scripts and workflows, run by src/announce-release.test.ts and
    // src/release.test.ts with real bash, git and jq.
    {
        id: 'M132',
        rules: 'REL-1',
        what: 'cut one character early',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '$codes[:3000]', replace: '$codes[:2999]' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M133',
        rules: 'REL-1',
        what: 'carriage returns kept',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'explode | map(select(. != 13))', replace: 'explode' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M134',
        rules: 'REL-1',
        what: 'trailing blanks kept',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '    | .[:$last + 1];', replace: '    | .;' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M135',
        rules: 'REL-1',
        what: 'trailing blanks by regular expression',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '((.release.body // "") | notes_codes) as $codes',
                replace: '((.release.body // "") | gsub("\\r"; "") | sub("\\\\s+\\\\z"; "") | explode) as $codes',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M136',
        rules: 'REL-1',
        what: 'empty notes leave a blank line and **Changes:**',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '      + (if $notes == "" then "" else "\\n\\n**Changes:**\\n" + $notes end))}',
                replace: '      + "\\n\\n**Changes:**\\n" + $notes)}',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M137',
        rules: 'REL-1',
        what: 'mentions not neutralized',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'implode | gsub(mention; "\\(.at)\\u200b\\(.w)"; "i")', replace: 'implode' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M138',
        rules: 'REL-1',
        what: 'the release heading names no package',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '"##### \\($package) - :rocket: Release', replace: '"##### :rocket: Release' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M139',
        rules: 'REL-1',
        what: 'mentions on a word boundary (the old rule)',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"',
                replace: '"(?<![\\\\p{L}\\\\p{N}])(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M140',
        rules: 'REL-1',
        what: 'mentions neutralized before the cut',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '($codes[:3000] | implode | gsub(',
                replace:
                    '($codes | implode | gsub("@(?<w>all|channel|here)"; "@\\u200b\\(.w)"; "i") | explode | .[:3000] | implode | gsub(',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M141',
        rules: 'REL-1',
        what: 'the links below the notes',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '     message: ("##### \\($package) - :rocket: Release v\\($version) successful"',
                replace:
                    '     message: ("##### \\($package) - :rocket: Release v\\($version) successful" + (if $notes == "" then "" else "\\n\\n**Changes:**\\n" + $notes + "\\n" end)',
            },
            {
                find: '      + (if $notes == "" then "" else "\\n\\n**Changes:**\\n" + $notes end))}',
                replace: '      + "")}',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M142',
        rules: 'REL-1',
        what: 'a closing fence after the \u2026',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '+ (if $cut then "\u2026" else "" end)) as $notes',
                replace: '+ (if $cut then "\u2026\\n```" else "" end)) as $notes',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M143',
        rules: 'REL-1',
        what: 'no blank line before the changes',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '      + (if $notes == "" then "" else "\\n\\n**Changes:**\\n" + $notes end))}',
                replace: '      + (if $notes == "" then "" else "\\n**Changes:**\\n" + $notes end))}',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M144',
        rules: 'REL-1',
        what: 'release link from html_url',
        file: '.github/scripts/announce-release.sh',
        edits: [
            { find: '(https://github.com/\\($repo)/releases/tag/\\($tag | @uri))', replace: '(\\(.release.html_url))' },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M145',
        rules: 'REL-1',
        what: 'a key Mattermost does not take',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '  | {channel_id: (', replace: '  | {props: {}, channel_id: (' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M146',
        rules: 'REL-1',
        what: 'no JSON content type',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: "-X POST -H 'Content-Type: application/json' ", replace: '-X POST ' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M147',
        rules: 'REL-1',
        what: 'PUT, not POST',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '-X POST -H', replace: '-X PUT -H' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M148',
        rules: 'REL-1',
        what: 'trailing slash kept',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '($ENV.MATTERMOST_BASE_URL | sub("/+$"; "") + "/posts" | tojson)',
                replace: '($ENV.MATTERMOST_BASE_URL + "/posts" | tojson)',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M149',
        rules: 'REL-1',
        what: 'token as an argument',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '-K "$request" 2>/dev/null)',
                replace: '-K "$request" -H "Authorization: Bearer $MATTERMOST_BOT_TOKEN" 2>/dev/null)',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M150',
        rules: 'REL-1',
        what: 'URL as an argument',
        file: '.github/scripts/announce-release.sh',
        edits: [
            { find: '-K "$request" 2>/dev/null)', replace: '-K "$request" "$MATTERMOST_BASE_URL/posts" 2>/dev/null)' },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M151',
        rules: 'REL-1',
        what: 'no -w',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: " -w '%{http_code}'", replace: '' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M152',
        rules: 'REL-1',
        what: 'no --max-time',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: ' --max-time 30', replace: '' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M153',
        rules: 'REL-1',
        what: 'only 200 counts',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '[[ "$status" != 2* ]]', replace: '[ "$status" != 200 ]' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M154',
        rules: 'REL-1',
        what: 'one secret checked',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: 'SECRETS="MATTERMOST_BASE_URL MATTERMOST_BOT_TOKEN MATTERMOST_BOT_CHANNEL_ID"',
                replace: 'SECRETS="MATTERMOST_BASE_URL"',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M155',
        rules: 'REL-1',
        what: 'false counts as set',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: 'is_set() { [ -n "${!1:-}" ] && [ "${!1}" != false ]; }',
                replace: 'is_set() { [ -n "${!1:-}" ]; }',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M156',
        rules: 'REL-1',
        what: 'commands not stopped',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'echo "::stop-commands::$token"', replace: 'true' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M157',
        rules: 'REL-1',
        what: 'fixed token',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: "token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')",
                replace: 'token=0123456789abcdef0123456789abcdef',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M158',
        rules: 'REL-1',
        what: 'a tag with no release fails the dry run',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'grep -q \'HTTP 404\' "$tmp/gh.err"', replace: 'false' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M159',
        rules: 'REL-1',
        what: 'dry run reads the latest whatever the tag',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'path="releases/tags/$RELEASE_TAG"', replace: 'path="releases/latest"' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M160',
        rules: 'REL-1',
        what: 'dry run never fails',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '    echo "::error::$1"\n    exit 1', replace: '    echo "::error::$1"\n    exit 0' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M161',
        rules: 'REL-1',
        what: 'npm reads unbounded',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '--prefer-online --fetch-retries=0 --fetch-timeout=20000', replace: '--prefer-online' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M162',
        rules: 'REL-1',
        what: 'deadline counts only pauses',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: 'deadline=$((SECONDS + wait_for))\n  until npm_lists; do\n    if [ "$SECONDS" -ge "$deadline" ]; then',
                replace:
                    'waited=0\n  until npm_lists; do\n    waited=$((waited + 1)); if [ "$waited" -gt "$wait_for" ]; then',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M163',
        rules: 'REL-1',
        what: 'no wait for npm',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'until npm_lists; do', replace: 'until true; do' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M164',
        rules: 'REL-1',
        what: 'text, not message',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '     message: ("##### \\($package) - :rocket: Release v\\($version) successful"',
                replace: '     text: ("##### \\($package) - :rocket: Release v\\($version) successful"',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M165',
        rules: 'REL-1',
        what: 'real channel id in the dry run',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  | {channel_id: (if $dry then "<MATTERMOST_BOT_CHANNEL_ID>" else $ENV.MATTERMOST_BOT_CHANNEL_ID end),',
                replace: '  | {channel_id: $ENV.MATTERMOST_BOT_CHANNEL_ID,',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M166',
        rules: 'REL-1',
        what: 'failure notice: text, not message',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '     message: ("##### \\($package) - :rotating_light: Release',
                replace: '     text: ("##### \\($package) - :rotating_light: Release',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M167',
        rules: 'REL-1',
        what: 'failure notice: real channel id in the dry run',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '    {channel_id: (if $dry then "<MATTERMOST_BOT_CHANNEL_ID>" else $ENV.MATTERMOST_BOT_CHANNEL_ID end),',
                replace: '    {channel_id: $ENV.MATTERMOST_BOT_CHANNEL_ID,',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M168',
        rules: 'REL-2',
        what: 'invalid markers accepted',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: 'if marker=$(invalid_marker "$1"); then', replace: 'if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M169',
        rules: 'REL-2',
        what: 'leading zeros accepted',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: "NUMBER='(0|[1-9][0-9]*)'", replace: "NUMBER='([0-9]+)'" }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M170',
        rules: 'REL-2',
        what: 'two versions accepted',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: 'if [ -n "$version" ] && [ "$version" != "$marker" ]; then', replace: 'if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M171',
        rules: 'REL-2',
        what: 'the same version twice refused',
        file: '.github/scripts/release-markers.sh',
        edits: [
            {
                find: 'if [ -n "$version" ] && [ "$version" != "$marker" ]; then',
                replace: 'if [ -n "$version" ]; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M172',
        rules: 'REL-2',
        what: 'bumps before [version:]',
        file: '.github/scripts/release-markers.sh',
        edits: [
            {
                find: '  if [[ $1 =~ $VERSION_MARKER ]]; then\n    echo "explicit:${BASH_REMATCH[1]}"\n    return\n  fi\n  local kind\n  for kind in $2; do\n    if holds "[bump:$kind]" "$1"; then\n      echo "$kind"\n      return\n    fi\n  done',
                replace:
                    '  local kind\n  for kind in $2; do\n    if holds "[bump:$kind]" "$1"; then\n      echo "$kind"\n      return\n    fi\n  done\n  if [[ $1 =~ $VERSION_MARKER ]]; then\n    echo "explicit:${BASH_REMATCH[1]}"\n    return\n  fi',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M173',
        rules: 'REL-2',
        what: 'HEAD not validated',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '  refuse_invalid "$head_directives"\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M174',
        rules: 'REL-2',
        what: 'range not validated',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '    refuse_invalid "$range_directives"\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M175',
        rules: 'REL-2',
        what: "HEAD's markers read anywhere",
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: 'head_directives=$DIRECTIVES', replace: 'head_directives=$(git log -1 --format=%B HEAD)' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M176',
        rules: 'REL-2',
        what: 'range markers read anywhere',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: "        range_directives+=$'\\n'$COMMIT_DIRECTIVES",
                replace: "        range_directives+=$'\\n'${record#*$'\\x1f'}",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M177',
        rules: 'REL-2',
        what: '[bump:none] honoured on earlier commits',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'marker=$(bump_marker "$range_directives" "major minor patch")',
                replace: 'marker=$(bump_marker "$range_directives" "none major minor patch")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M178',
        rules: 'REL-2',
        what: 'range overrides HEAD',
        file: '.github/scripts/release-plan.sh',
        edits: [
            { find: '  if [ -z "$marker" ]; then\n    # Every commit', replace: '  if true; then\n    # Every commit' },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M179',
        rules: 'REL-2',
        what: 'minor before major on HEAD',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'head_marker=$(bump_marker "$head_directives" "none major minor patch")',
                replace: 'head_marker=$(bump_marker "$head_directives" "none minor major patch")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M180',
        rules: 'REL-2',
        what: 'minor before major in the range',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'marker=$(bump_marker "$range_directives" "major minor patch")',
                replace: 'marker=$(bump_marker "$range_directives" "minor major patch")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M181',
        rules: 'REL-2',
        what: 'last tag reachable only',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'last_tag=$(highest_version_tag "$(git tag -l \'v*\')" "")',
                replace: 'last_tag=$(highest_version_tag "$(git tag --merged HEAD)" "")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M182',
        rules: 'REL-2',
        what: 'versions compared as text',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '      if [ -z "$best" ] || version_above "${tag#v}" "${best#v}"; then best=$tag; fi',
                replace: '      if [ -z "$best" ] || [[ ${tag#v} > ${best#v} ]]; then best=$tag; fi',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M183',
        rules: 'REL-2',
        what: 'any v tag is a version',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: "VERSION_TAG='^v[0-9]+\\.[0-9]+\\.[0-9]+$'", replace: "VERSION_TAG='^v'" }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M184',
        rules: 'REL-2',
        what: 'a held merge fails',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '    if git merge-base --is-ancestor HEAD "$last_tag"; then', replace: '    if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M185',
        rules: 'REL-2',
        what: 'a merge off the line is released',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '    fail "The last version, $last_tag, is on a commit that HEAD does not reach',
                replace:
                    '    release_nothing "x"; fail "The last version, $last_tag, is on a commit that HEAD does not reach',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M186',
        rules: 'REL-2',
        what: 'explicit version not checked against the last tag',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '      if [ -n "$last_tag" ] && ! version_above "$version" "$last_version"; then',
                replace: '      if false; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M187',
        rules: 'REL-2',
        what: 'npm not read',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  # Above every version npm lists too: a pre-release is below its version.\n  read_listed_versions\n',
                replace: '  # Above every version npm lists too: a pre-release is below its version.\n  listed=""\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M188',
        rules: 'REL-2',
        what: 'a pre-release npm lists counts as its version',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '    if [[ $one == "$core-"* ]]; then', replace: '    if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M189',
        rules: 'REL-2',
        what: 'a pre-release npm lists is ignored',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '      if version_above "$core" "$version"; then\n        fail "npm lists $PACKAGE@$one, above $version.',
                replace: '      if false; then\n        fail "npm lists $PACKAGE@$one, above $version.',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M190',
        rules: 'REL-2',
        what: 'one listed version not read',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'listed=$(jq -r \'if type == "array" then .[] else . end\' <<< "$out")',
                replace: 'listed=$(jq -r \'.[]\' <<< "$out")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M191',
        rules: 'REL-2',
        what: 'a package npm lacks fails',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '  elif [[ $out == *\'"E404"\'* ]]; then', replace: '  elif false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M192',
        rules: 'REL-2',
        what: 'npm unreadable counts as nothing listed',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  else\n    fail "npm\'s list of the versions of $PACKAGE could not be read. Nothing is released."\n  fi\n}',
                replace: '  else\n    listed=""\n  fi\n}',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M193',
        rules: 'REL-2',
        what: 'state rule only without a tag',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  if [ -z "$last_tag" ] || ! git cat-file -e "$last_tag^{commit}:$MARKERS_PATH" 2> /dev/null; then',
                replace: '  if [ -z "$last_tag" ]; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M194',
        rules: 'REL-2',
        what: 'state rule only with a tag',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  if [ -z "$last_tag" ] || ! git cat-file -e "$last_tag^{commit}:$MARKERS_PATH" 2> /dev/null; then',
                replace:
                    '  if [ -n "$last_tag" ] && ! git cat-file -e "$last_tag^{commit}:$MARKERS_PATH" 2> /dev/null; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M195',
        rules: 'REL-2',
        what: 'state rule by the push before it',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '"$last_tag^{commit}:$MARKERS_PATH"', replace: '"HEAD^1:$MARKERS_PATH"' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M196',
        rules: 'REL-2',
        what: 'state rule by publish.yml',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '"$last_tag^{commit}:$MARKERS_PATH"',
                replace: '"$last_tag^{commit}:.github/workflows/publish.yml"',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M197',
        rules: 'REL-2',
        what: 'state rule read at HEAD',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '"$last_tag^{commit}:$MARKERS_PATH"', replace: '"HEAD:$MARKERS_PATH"' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M198',
        rules: 'REL-2',
        what: 'state rule by release-plan.sh',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'MARKERS_PATH=.github/scripts/release-markers.sh',
                replace: 'MARKERS_PATH=.github/scripts/release-plan.sh',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M199',
        rules: 'REL-2',
        what: 'state rule takes any marker',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '      none | explicit:*) ;;\n      *)\n        if [ -z "$last_tag" ]; then',
                replace:
                    '      none | explicit:* | major | minor | patch | "") ;;\n      *)\n        if [ -z "$last_tag" ]; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M200',
        rules: 'REL-2',
        what: "state rule reads the range's marker",
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '    case "$head_marker" in', replace: '    case "$marker" in' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M201',
        rules: 'REL-2',
        what: 'a tagged HEAD is not a re-run',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'if [ -n "$head_tag" ]; then\n  version=${head_tag#v}',
                replace: 'if false; then\n  version=${head_tag#v}',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M202',
        rules: 'REL-2',
        what: 're-run summary from the highest tag',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'last_tag=$(highest_version_tag "$(git tag --merged HEAD)" "$head_tag")',
                replace: 'last_tag=$(highest_version_tag "$(git tag -l \'v*\')" "$head_tag")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M203',
        rules: 'REL-2',
        what: '[deploy_summary] ignored',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'if holds \'[deploy_summary]\' "$head_directives"; then\n  # Command substitution',
                replace: 'if false; then\n  # Command substitution',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M204',
        rules: 'REL-2',
        what: 'directive lines kept in the summary',
        file: '.github/scripts/release-plan.sh',
        edits: [
            { find: '  head_notes=$(lines_matching "$TEXT" "$SUMMARY_DIRECTIVE" keep)', replace: '  head_notes=$TEXT' },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M205',
        rules: 'REL-2',
        what: "carriage returns kept in a commit's message",
        file: '.github/scripts/release-markers.sh',
        edits: [
            {
                find: '  local message=${2//$CR/} subject_directive=""',
                replace: '  local message=$2 subject_directive=""',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M206',
        rules: 'REL-2',
        what: 'summary without its last newline',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: "  summary=${head_notes:+$head_notes$'\\n'}", replace: '  summary=$head_notes' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M207',
        rules: 'REL-2',
        what: 'merge commits listed',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'log=$(git log --no-merges --format=$\'%x1e%H%x1f%s%x1f%B\' "$range")',
                replace: 'log=$(git log --format=$\'%x1e%H%x1f%s%x1f%B\' "$range")',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M208',
        rules: 'REL-2',
        what: '[skip changelog] in a subject drops the commit',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '        "Release v"* | "[bump:"* | "[version:"*) ;;',
                replace: '        "Release v"* | "[bump:"* | "[version:"* | *"[skip changelog]"*) ;;',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M209',
        rules: 'REL-2',
        what: '[skip changelog] on a directive line kept',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '          if ! holds \'[skip changelog]\' "$COMMIT_DIRECTIVES"; then',
                replace: '          if true; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M210',
        rules: 'REL-2',
        what: 'Release v subjects kept',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '"Release v"* | "[bump:"*', replace: '"[bump:"*' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M211',
        rules: 'REL-2',
        what: 'marker subjects kept',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '        "Release v"* | "[bump:"* | "[version:"*) ;;', replace: '        "Release v"*) ;;' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M212',
        rules: 'REL-2',
        what: '16 subjects',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: 'while [ "$count" -lt 15 ]', replace: 'while [ "$count" -lt 16 ]' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M213',
        rules: 'REL-2',
        what: '[notify] ignored',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '&& ! holds \'[notify]\' "$head_directives"; then', replace: '; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M214',
        rules: 'REL-2',
        what: '[skip notification] read anywhere',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'if holds \'[skip notification]\' "$head_directives"',
                replace: 'if holds \'[skip notification]\' "$message"',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M215',
        rules: 'REL-2',
        what: 'summary commands not stopped',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: 'echo "::stop-commands::$token"\necho "Summary:"', replace: 'echo "Summary:"' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M216',
        rules: 'REL-2',
        what: "dry run reads HEAD's message, not the pull request",
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  DIRECTIVES=$(lines_matching "$SUBJECT"$\'\\n\'"$TEXT" "$DIRECTIVE")',
                replace: '  read_commit "$head" "$(git log -1 --format=%B HEAD)" || lookup_failed "$head"',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M217',
        rules: 'REL-2',
        what: 'release before publish',
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: 'npm pkg set "version=$VERSION" || fail "The version could not be written into package.json"\n',
                replace:
                    'npm pkg set "version=$VERSION" || fail "The version could not be written into package.json"\ngh release create "$TAG" --repo "$GITHUB_REPOSITORY" --target "$head" --title "$TAG" --notes-file "$RELEASE_SUMMARY_FILE" > /dev/null\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M218',
        rules: 'REL-2',
        what: 'a re-run publishes again',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: 'if $tagged && npm_lists; then', replace: 'if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M219',
        rules: 'REL-2',
        what: 'a tagged HEAD is never published',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: 'if $tagged && npm_lists; then', replace: 'if $tagged; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M220',
        rules: 'REL-2',
        what: 'release made again',
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: 'if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json tagName > /dev/null 2>&1; then',
                replace: 'if false; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M221',
        rules: 'REL-2',
        what: 'version not written into package.json',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: 'npm pkg set "version=$VERSION" || fail', replace: 'true || fail' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M222',
        rules: 'REL-2',
        what: 'release on the default branch',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: ' --target "$head"', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M223',
        rules: 'REL-2',
        what: 'a failed publish carries on',
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: 'elif ! npm publish --provenance; then',
                replace: 'elif ! npm publish --provenance && false; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M224',
        rules: 'REL-2',
        what: 'no provenance',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: 'elif ! npm publish --provenance; then', replace: 'elif ! npm publish; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M225',
        rules: 'REL-2',
        what: 'a tagged HEAD told to push its tag',
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: '  if $tagged; then\n    fail "npm did not publish',
                replace: '  if false; then\n    fail "npm did not publish',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M226',
        rules: 'REL-1',
        what: 'failure notice ignores [bump:none]',
        file: '.github/scripts/announce-release.sh',
        edits: [
            { find: '  elif [ "$(bump_marker "$DIRECTIVES" "none")" = none ]; then', replace: '  elif false; then' },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M227',
        rules: 'REL-1',
        what: 'failure notice reads [bump:none] anywhere',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'bump_marker "$DIRECTIVES" "none"', replace: 'bump_marker "$message" "none"' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M228',
        rules: 'REL-1',
        what: 'failure notice: [bump:none] over a version',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  elif [ "$(bump_marker "$DIRECTIVES" "none")" = none ]; then',
                replace: '  elif holds \'[bump:none]\' "$DIRECTIVES"; then',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M229',
        rules: 'REL-1',
        what: 'failure notice names no version',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '--arg version "${RELEASE_VERSION:-}"', replace: '--arg version ""' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M230',
        rules: 'REL-1',
        what: 'failure notice links no run',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'actions/runs/\\($run | @uri)', replace: 'actions' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M231',
        rules: 'REL-1',
        what: 'failure notice names no job',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '      + "\\n`Failed at` \\($job)"\n', replace: '' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M232',
        rules: 'REL-1',
        what: 'failure notice posts without secrets',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '    warn "Not set for this run:$missing; the failure notice was not posted in Langsys Logs"\n    exit 0\n',
                replace: '',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M233',
        rules: 'REL-1',
        what: 'failure notice posts in a dry run',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  if $dry; then\n    echo "Dry run: nothing is posted."\n    printf',
                replace: '  if false; then\n    echo "Dry run: nothing is posted."\n    printf',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M234',
        rules: 'REL-1',
        what: 'failure notice fails the job',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  post "$payload" "The failure notice could not be posted"\n  exit 0',
                replace: '  post "$payload" "The failure notice could not be posted"\n  exit 1',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M235',
        rules: 'REL-2',
        what: 'squash merging not checked',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: 'if [ "$got" != "$want" ]; then wrong=',
                replace: 'if [ "$got" != "$want" ] && [ "$name" != allow_squash_merge ]; then wrong=',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M236',
        rules: 'REL-2',
        what: 'a setting it cannot see passes',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: 'if [ "$got" != "$want" ]; then wrong=',
                replace: 'if [ "$got" != "$want" ] && [ "$got" != null ]; then wrong=',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M237',
        rules: 'REL-2',
        what: 'environment not checked',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [{ find: 'if [ "$allowed" != true ]; then', replace: 'if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M238',
        rules: 'REL-2',
        what: 'a tag rule counts',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: '--jq \'.branch_policies[] | select((.type // "branch") == "branch") | .name\'',
                replace: "--jq '.branch_policies[] | .name'",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M239',
        rules: 'REL-2',
        what: 'a rule is not a pattern',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [{ find: '[[ main == $name ]]', replace: '[[ main == "$name" ]]' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M240',
        rules: 'REL-2',
        what: 'protected branches taken as main',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: '    allowed=$(gh api "repos/$repo/branches/main" --jq \'.protected\') \\',
                replace: '    allowed=true; true \\',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M241',
        rules: 'REL-2',
        what: 'settings check stops at the first problem',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: '  status=1\nelse\n  echo "Merges are merge commits only',
                replace: '  exit 1\nelse\n  echo "Merges are merge commits only',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M242',
        rules: 'REL-1',
        what: 'failure notice on always()',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "if: github.event_name == 'push' && failure()",
                replace: "if: github.event_name == 'push' && always()",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M243',
        rules: 'REL-1',
        what: 'failure notice after the release only',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '    needs: [ci, release]\n', replace: '    needs: release\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M244',
        rules: 'REL-1',
        what: 'failure notice names one job',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "FAILED_JOB: ${{ needs.ci.result == 'failure' && 'Tests' || 'Release' }}",
                replace: 'FAILED_JOB: Release',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M245',
        rules: 'REL-1',
        what: 'failure notice without the version',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '          RELEASE_VERSION: ${{ needs.release.outputs.version }}\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M246',
        rules: 'REL-1',
        what: 'failure notice can fail the run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '      - name: Post the failure notice in Langsys Logs\n        continue-on-error: true\n',
                replace: '      - name: Post the failure notice in Langsys Logs\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M247',
        rules: 'REL-2',
        what: 'no queue',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '\n  queue: max\n', replace: '\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M248',
        rules: 'REL-2',
        what: 'cancels in progress',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '\n  queue: max\n', replace: '\n  queue: max\n  cancel-in-progress: true\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M249',
        rules: 'REL-2',
        what: 'one group for every run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "group: ${{ github.event_name == 'push' && 'release' || github.run_id }}",
                replace: 'group: release',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M250',
        rules: 'REL-2',
        what: 'a group per run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "group: ${{ github.event_name == 'push' && 'release' || github.run_id }}",
                replace: 'group: ${{ github.run_id }}',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M251',
        rules: 'REL-2',
        what: 'the release job queues alone',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "concurrency:\n  group: ${{ github.event_name == 'push' && 'release' || github.run_id }}\n  queue: max\n\n",
                replace: '',
            },
            {
                find: '    environment: npm-publish\n',
                replace: '    environment: npm-publish\n    concurrency:\n      group: release\n      queue: max\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M252',
        rules: 'REL-2',
        what: 'summary as a job output',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '      version: ${{ steps.plan.outputs.version }}\n',
                replace:
                    '      version: ${{ steps.plan.outputs.version }}\n      summary: ${{ steps.plan.outputs.summary }}\n',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M253',
        rules: 'REL-2',
        what: 'dry run with write access',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '  dry-run:\n    name: Dry run\n',
                replace: '  dry-run:\n    name: Dry run\n    permissions:\n      contents: write\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M254',
        rules: 'REL-2',
        what: 'plan without the package',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '          PACKAGE: langsys-js-vue\n          RELEASE_SUMMARY_FILE: ${{ runner.temp }}/release-summary.md\n          GH_TOKEN: ${{ github.token }}\n        run: bash .github/scripts/release-plan.sh',
                replace:
                    '          RELEASE_SUMMARY_FILE: ${{ runner.temp }}/release-summary.md\n          GH_TOKEN: ${{ github.token }}\n        run: bash .github/scripts/release-plan.sh',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M255',
        rules: 'REL-2',
        what: 'runs on release: published too',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '  push:\n    branches: [main]\n',
                replace: '  push:\n    branches: [main]\n  release:\n    types: [published]\n',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M256',
        rules: 'REL-2',
        what: 'a manual run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '  pull_request:\n    types: [opened, synchronize, reopened, edited]\n',
                replace: '  pull_request:\n    types: [opened, synchronize, reopened, edited]\n  workflow_dispatch:\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M257',
        rules: 'REL-2',
        what: 'pull request edits not dry-run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '    types: [opened, synchronize, reopened, edited]\n',
                replace: '    types: [opened, synchronize, reopened]\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M258',
        rules: 'REL-2',
        what: 'release without CI',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "    if: github.event_name == 'push'\n    needs: ci\n",
                replace: "    if: github.event_name == 'push'\n",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M259',
        rules: 'REL-2',
        what: 'CI also on push to main',
        file: '.github/workflows/ci.yml',
        edits: [{ find: 'on:\n  pull_request:\n', replace: 'on:\n  push:\n    branches: [main]\n  pull_request:\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M260',
        rules: 'REL-2',
        what: 'no environment',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '    environment: npm-publish\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M261',
        rules: 'REL-2',
        what: 'shallow checkout for the release',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '      - uses: actions/checkout@v5\n        with:\n          fetch-depth: 0\n\n      - name: Work out the version and summary',
                replace: '      - uses: actions/checkout@v5\n\n      - name: Work out the version and summary',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M262',
        rules: 'REL-2',
        what: 'shallow checkout for the dry run',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '      - uses: actions/checkout@v5\n        with:\n          fetch-depth: 0\n\n      - name: Show what',
                replace: '      - uses: actions/checkout@v5\n\n      - name: Show what',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M263',
        rules: 'REL-2',
        what: 'publish step unconditioned',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "      - name: Publish to npm, then tag and release on GitHub\n        if: steps.plan.outputs.release == 'true'\n",
                replace: '      - name: Publish to npm, then tag and release on GitHub\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M264',
        rules: 'REL-1',
        what: 'announced despite [skip notification]',
        file: '.github/workflows/publish.yml',
        edits: [{ find: " && steps.plan.outputs.notify == 'true'\n", replace: '\n' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M265',
        rules: 'REL-1',
        what: 'announce if: always()',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '        if: success() && steps.plan', replace: '        if: always() && steps.plan' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M266',
        rules: 'REL-1',
        what: 'announce continue-on-error dropped',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "        if: success() && steps.plan.outputs.release == 'true' && steps.plan.outputs.notify == 'true'\n        continue-on-error: true\n",
                replace:
                    "        if: success() && steps.plan.outputs.release == 'true' && steps.plan.outputs.notify == 'true'\n",
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M267',
        rules: 'REL-1',
        what: 'announce step limit inside the window',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '        timeout-minutes: 10\n', replace: '        timeout-minutes: 5\n' }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M268',
        rules: 'REL-2',
        what: 'the PR body through env',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "          DRY_RUN: 'true'\n",
                replace: "          DRY_RUN: 'true'\n          PR_BODY: ${{ github.event.pull_request.body }}\n",
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M269',
        rules: 'REL-2',
        what: 'commits through env',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: "          DRY_RUN: 'true'\n",
                replace: "          DRY_RUN: 'true'\n          COMMITS: ${{ toJSON(github.event.commits) }}\n",
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M270',
        rules: 'REL-1',
        what: 'announce reads another output',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '          RELEASE_TAG: ${{ steps.plan.outputs.tag }}\n',
                replace: '          RELEASE_TAG: ${{ steps.plan.outputs.version }}\n',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M271',
        rules: 'REL-2',
        what: 'dry run not a dry run',
        file: '.github/workflows/publish.yml',
        edits: [{ find: "          DRY_RUN: 'true'\n", replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M272',
        rules: 'REL-1',
        what: 'announce dry run publishes',
        file: '.github/workflows/announce-dry-run.yml',
        edits: [
            {
                find: '        run: bash .github/scripts/announce-release.sh\n',
                replace:
                    '        run: bash .github/scripts/announce-release.sh\n\n      - run: npm publish --provenance\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M273',
        rules: 'REL-1',
        what: 'announce dry run handed a secret value',
        file: '.github/workflows/announce-dry-run.yml',
        edits: [{ find: "${{ secrets.MATTERMOST_BOT_TOKEN != '' }}", replace: '${{ secrets.MATTERMOST_BOT_TOKEN }}' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M274',
        rules: 'REL-2',
        what: 'marker words in one case only',
        file: '.github/scripts/release-markers.sh',
        edits: [
            {
                find: "MARKER_TOKEN='\\[[[:space:]]*([Vv][Ee][Rr][Ss][Ii][Oo][Nn]|[Bb][Uu][Mm][Pp])[[:space:]]*:[^]]*\\]'",
                replace: "MARKER_TOKEN='\\[[[:space:]]*(version|bump)[[:space:]]*:[^]]*\\]'",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M275',
        rules: 'REL-2',
        what: 'no spaces inside a marker',
        file: '.github/scripts/release-markers.sh',
        edits: [
            {
                find: "MARKER_TOKEN='\\[[[:space:]]*([Vv][Ee][Rr][Ss][Ii][Oo][Nn]|[Bb][Uu][Mm][Pp])[[:space:]]*:[^]]*\\]'",
                replace: "MARKER_TOKEN='\\[([Vv][Ee][Rr][Ss][Ii][Oo][Nn]|[Bb][Uu][Mm][Pp]):[^]]*\\]'",
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M276',
        rules: 'REL-2',
        what: 'no space before the colon',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: '[Bb][Uu][Mm][Pp])[[:space:]]*:[^]]*', replace: '[Bb][Uu][Mm][Pp]):[^]]*' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M277',
        rules: 'REL-1',
        what: 'mentions by reference not quieted',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: 'gsub(mention; "\\(.at)\\u200b\\(.w)"; "i")',
                replace: 'gsub("@(?<w>all|channel|here)"; "@\\u200b\\(.w)"; "i")',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M278',
        rules: 'REL-1',
        what: '@ references not read',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"', replace: '"(?<at>@)(?<w>"' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M279',
        rules: 'REL-1',
        what: '&commat; not read',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"', replace: '"(?<at>@|&#0*64;|&#x0*40;)(?<w>"' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M280',
        rules: 'REL-1',
        what: 'no leading zeros',
        file: '.github/scripts/announce-release.sh',
        edits: [
            { find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"', replace: '"(?<at>@|&#64;|&#x40;|&commat;)(?<w>"' },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M281',
        rules: 'REL-1',
        what: 'letters as references not read',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '      + ([$c, $c - 32] | map("|&#0*\\(.);|&#x0*\\(hex);") | add) + ")";',
                replace: '      + ")";',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M282',
        rules: 'REL-1',
        what: 'upper-case letter references not read',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '[$c, $c - 32] | map(', replace: '[$c] | map(' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M283',
        rules: 'REL-1',
        what: 'hex letter references not read',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'map("|&#0*\\(.);|&#x0*\\(hex);")', replace: 'map("|&#0*\\(.);")' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M284',
        rules: 'REL-1',
        what: 'zero-width space before the @',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: '"\\(.at)\\u200b\\(.w)"', replace: '"\\u200b\\(.at)\\(.w)"' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M285',
        rules: 'REL-1',
        what: 'case-sensitive mention',
        file: '.github/scripts/announce-release.sh',
        edits: [
            { find: 'gsub(mention; "\\(.at)\\u200b\\(.w)"; "i")', replace: 'gsub(mention; "\\(.at)\\u200b\\(.w)")' },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M286',
        rules: 'REL-1',
        what: '@ reference without its ;',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"',
                replace: '"(?<at>@|&#0*64;?|&#x0*40;?|&commat;?)(?<w>"',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M287',
        rules: 'REL-1',
        what: 'letter reference without its ;',
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: 'map("|&#0*\\(.);|&#x0*\\(hex);")', replace: 'map("|&#0*\\(.);?|&#x0*\\(hex);?")' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M288',
        rules: 'REL-1',
        what: 'at most eight digits',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '"(?<at>@|&#0*64;|&#x0*40;|&commat;)(?<w>"',
                replace: '"(?<at>@|&#0{0,6}64;|&#x0*40;|&commat;)(?<w>"',
            },
        ],
        check: vitest('src/announce-release.test.ts'),
    },

    // CONF-2: the stand-ins for npm and GitHub refuse every request but the right one. Each of
    // these sends a wrong request that a stand-in answering loosely would let through.
    {
        id: 'M289',
        rules: 'REL-2',
        what: 'publishes without provenance',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: 'elif ! npm publish --provenance; then', replace: 'elif ! npm publish; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M290',
        rules: 'REL-2',
        what: "a re-run asks npm about another package's version",
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: '[ "$(npm view "$PACKAGE@$VERSION" version \\',
                replace: '[ "$(npm view "langsys-js-typescript@$VERSION" version \\',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M291',
        rules: 'REL-2',
        what: "a re-run's read of npm may come from its cache",
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: '    --prefer-online --fetch-retries=0 --fetch-timeout=20000 2> /dev/null || true)',
                replace: '    --fetch-retries=0 --fetch-timeout=20000 2> /dev/null || true)',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M292',
        rules: 'REL-2',
        what: "looks for the tag's release in whatever repository gh guesses",
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: 'if gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json tagName',
                replace: 'if gh release view "$TAG" --json tagName',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M293',
        rules: 'REL-2',
        what: 'makes the release in whatever repository gh guesses',
        file: '.github/scripts/release-publish.sh',
        edits: [
            {
                find: 'gh release create "$TAG" --repo "$GITHUB_REPOSITORY" --target',
                replace: 'gh release create "$TAG" --target',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M294',
        rules: 'REL-2',
        what: 'titles the release with the bare version',
        file: '.github/scripts/release-publish.sh',
        edits: [{ find: '--target "$head" --title "$TAG"', replace: '--target "$head" --title "$VERSION"' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M295',
        rules: 'REL-2',
        what: "the plan reads another package's versions",
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'npm view "$PACKAGE" versions --json --prefer-online --fetch-retries=2',
                replace: 'npm view "langsys-js-typescript" versions --json --prefer-online --fetch-retries=2',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M296',
        rules: 'REL-2',
        what: "the plan's read of npm's versions may come from its cache",
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: 'npm view "$PACKAGE" versions --json --prefer-online --fetch-retries=2',
                replace: 'npm view "$PACKAGE" versions --json --fetch-retries=2',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M297',
        rules: 'REL-2',
        what: "reads another repository's merge settings",
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: 'settings=$(gh api "repos/$repo" --jq',
                replace: 'settings=$(gh api "repos/langsys/langsys-js-typescript" --jq',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M298',
        rules: 'REL-2',
        what: "reads another environment's deployment rules",
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: 'policy=$(gh api "repos/$repo/environments/$environment" --jq',
                replace: 'policy=$(gh api "repos/$repo/environments/production" --jq',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M299',
        rules: 'REL-2',
        what: 'reads whether main is protected with a write',
        file: '.github/scripts/check-merge-settings.sh',
        edits: [
            {
                find: 'allowed=$(gh api "repos/$repo/branches/main" --jq \'.protected\')',
                replace: 'allowed=$(gh api "repos/$repo/branches/main" --jq \'.protected\' -X PUT)',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    // Spec 8.10.2: a merge read through its pull request as it stands, the dry run's subject and
    // directive-line limit, the permissions the lookups and the run's start need, and the
    // deploy-notice post with its Duration line.
    {
        id: 'M300',
        rules: 'REL-2',
        what: 'a merge is read as its merge commit, never through its pull request',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: '  [ -n "$body_directives" ] || return 0\n', replace: '  return 0\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M301',
        rules: 'REL-2',
        what: 'any pull request GitHub lists for the commit is taken as the one that merged it',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: 'map(select(.merge_commit_sha == "\'"$1"\'"))', replace: 'map(.)' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M302',
        rules: 'REL-2',
        what: 'a lookup that fails reads the body',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: '    || return 1\n', replace: '    || return 0\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M303',
        rules: 'REL-2',
        what: 'every commit is looked up',
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: '  [ -n "$body_directives" ] || return 0\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M304',
        rules: 'REL-2',
        what: "carriage returns kept in a pull request's description",
        file: '.github/scripts/release-markers.sh',
        edits: [{ find: '  TEXT=${TEXT//$CR/}\n', replace: '' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M305',
        rules: 'REL-2',
        what: "a subject line's markers are never read",
        file: '.github/scripts/release-markers.sh',
        edits: [
            { find: '  if [[ $SUBJECT =~ $DIRECTIVE ]]; then subject_directive="$SUBJECT"$\'\\n\'; fi\n', replace: '' },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M306',
        rules: 'REL-2',
        what: 'the dry run reads the bare title as the subject line',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '  SUBJECT="${title//$CR/} (#$number)"', replace: '  SUBJECT=${title//$CR/}' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M307',
        rules: 'REL-2',
        what: 'a directive line of 72 characters fails the dry run',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '    if [ "$length" -gt "$WRAP_COLUMNS" ]; then',
                replace: '    if [ "$length" -ge "$WRAP_COLUMNS" ]; then',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M308',
        rules: 'REL-2',
        what: 'directive lines counted in bytes',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '    length=$(jq -n --arg line "$line" \'$line | length\') || fail "A directive line of the description could not be measured"',
                replace: '    length=${#line}',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M309',
        rules: 'REL-2',
        what: 'directive lines of any length pass the dry run',
        file: '.github/scripts/release-plan.sh',
        edits: [{ find: '    if [ "$length" -gt "$WRAP_COLUMNS" ]; then', replace: '    if false; then' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M310',
        rules: 'REL-2',
        what: 'a re-run publishes below the highest version npm lists',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '      if version_above "$core" "$version"; then\n        fail "$head_tag is on HEAD',
                replace: '      if false; then\n        fail "$head_tag is on HEAD',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M311',
        rules: 'REL-2',
        what: "the summary from the merge commit's body",
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  head_notes=$(lines_matching "$TEXT" "$SUMMARY_DIRECTIVE" keep)',
                replace: '  head_notes=$(lines_matching "$BODY" "$SUMMARY_DIRECTIVE" keep)',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M312',
        rules: 'REL-2',
        what: 'a commit is looked up each time it is read',
        file: '.github/scripts/release-plan.sh',
        edits: [
            {
                find: '  elif [ -f "$read_commits/$1" ]; then\n    COMMIT_DIRECTIVES=$(< "$read_commits/$1")\n',
                replace: '',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M313',
        rules: 'REL-2',
        what: 'the dry run cannot look up pull requests',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '      pull-requests: read\n    steps:', replace: '    steps:' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M314',
        rules: 'REL-2',
        what: 'the release job cannot look up pull requests',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '      id-token: write\n      pull-requests: read\n', replace: '      id-token: write\n' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M315',
        rules: 'REL-2',
        what: 'the plan has no token',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '          RELEASE_SUMMARY_FILE: ${{ runner.temp }}/release-summary.md\n          GH_TOKEN: ${{ github.token }}\n        run: bash .github/scripts/release-plan.sh',
                replace:
                    '          RELEASE_SUMMARY_FILE: ${{ runner.temp }}/release-summary.md\n        run: bash .github/scripts/release-plan.sh',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M316',
        rules: 'REL-2',
        what: 'the tests ask for a permission the release workflow does not grant them',
        file: '.github/workflows/ci.yml',
        edits: [
            {
                find: '    runs-on: ubuntu-latest\n',
                replace: '    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      actions: read\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M317',
        rules: 'REL-1',
        what: 'the release job cannot read the run',
        file: '.github/workflows/publish.yml',
        edits: [{ find: '      actions: read\n    outputs:', replace: '    outputs:' }],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M318',
        rules: 'REL-1',
        what: "the failure notice's job cannot read the run or the pull request",
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '    permissions:\n      contents: read\n      pull-requests: read\n      actions: read\n    steps:',
                replace: '    permissions:\n      contents: read\n    steps:',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M319',
        rules: 'REL-1',
        what: 'the failure notice has no token',
        file: '.github/workflows/publish.yml',
        edits: [
            {
                find: '          RELEASE_VERSION: ${{ needs.release.outputs.version }}\n          GH_TOKEN: ${{ github.token }}\n',
                replace: '          RELEASE_VERSION: ${{ needs.release.outputs.version }}\n',
            },
        ],
        check: vitest('src/release.test.ts'),
    },
    {
        id: 'M320',
        rules: 'REL-1',
        what: 'the announcement dry run cannot read the run',
        file: '.github/workflows/announce-dry-run.yml',
        edits: [{ find: '      contents: read\n      actions: read\n', replace: '      contents: read\n' }],
        check: vitest('src/announce-release.test.ts'),
    },
    {
        id: 'M321',
        rules: 'REL-1',
        what: 'Duration after the links',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '      + (if $duration == "" then "" else "\\n`Duration` \\($duration)s" end)\n      + "\\n`Registry` [npm](https://www.npmjs.com/package/\\($package)/v/\\($version))"\n      + "\\n`Release notes` [GitHub](https://github.com/\\($repo)/releases/tag/\\($tag | @uri))"\n',
                replace:
                    '      + "\\n`Registry` [npm](https://www.npmjs.com/package/\\($package)/v/\\($version))"\n      + "\\n`Release notes` [GitHub](https://github.com/\\($repo)/releases/tag/\\($tag | @uri))"\n      + (if $duration == "" then "" else "\\n`Duration` \\($duration)s" end)\n',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M322',
        rules: 'REL-1',
        what: 'Duration not floored',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: "'(now - ($started | fromdateiso8601)) | floor | if . < 0 then 0 else . end'",
                replace: "'(now - ($started | fromdateiso8601)) | if . < 0 then 0 else . end'",
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M323',
        rules: 'REL-1',
        what: 'a run start it cannot read leaves the line out without a warning',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  warn "The run\'s start could not be read with gh api, so the post has no Duration line"',
                replace: '  :',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M324',
        rules: 'REL-1',
        what: "Duration from the run's creation",
        file: '.github/scripts/announce-release.sh',
        edits: [{ find: "--jq '.run_started_at'", replace: "--jq '.created_at'" }],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M325',
        rules: 'REL-1',
        what: "the failure notice posts nothing when HEAD's pull request cannot be looked up",
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '    warn "The pull request that merged HEAD could not be looked up with gh api, so the failure notice is posted whatever its markers say"',
                replace: '    exit 0',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M326',
        rules: 'REL-1',
        what: "the failure notice reads HEAD's merge commit, not its pull request",
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '  if ! read_commit "$(git rev-parse HEAD)" "$message"; then',
                replace: '  if ! DIRECTIVES=$(directive_lines "$message"); then',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M327',
        rules: 'REL-1',
        what: 'failure notice before a version heads "Release v failed"',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: 'Release \\(if $version == "" then "" else "v\\($version) " end)failed',
                replace: 'Release v\\($version) failed',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
    {
        id: 'M328',
        rules: 'REL-1',
        what: 'failure notice keeps the Version line without a version',
        file: '.github/scripts/announce-release.sh',
        edits: [
            {
                find: '      + (if $version == "" then "" else "\\n`Version` \\($version)" end)',
                replace: '      + "\\n`Version` \\($version)"',
            },
        ],
        check: vitest('src/announce-release.test.ts', 'src/release.test.ts'),
    },
];

/**
 * The pass the j-th mutation naming `file` takes, counting from `start`: the file's baseline
 * takes `start` itself. Counted over the whole table, so a mutation's pass does not move when
 * only some ids are run.
 */
export function contractPassOf(mutation, file, start) {
    const naming = MUTATIONS.filter((m) => m.check.files?.includes(file));
    const j = naming.indexOf(mutation);
    if (j < 0) throw new Error(`${mutation.id} names no ${file}`);
    return start + 1 + j;
}

/** How many mutations name each contract file: what its seed file's passes must hold. */
export function mutationsPerContractFile() {
    const counts = {};
    for (const m of MUTATIONS)
        for (const f of m.check.files ?? []) if (isContractFile(f)) counts[f] = (counts[f] ?? 0) + 1;
    return counts;
}

/**
 * Re-run this script inside a temporary worktree that reproduces the checkout, and exit with
 * its code. The checkout itself is never written to.
 */
function runInWorktree() {
    const git = (...args) => {
        const r = spawnSync('git', args, { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
        return r.stdout;
    };
    const root = git('rev-parse', '--show-toplevel').trim();
    const head = git('rev-parse', 'HEAD').trim();
    const dir = join(mkdtempSync(join(tmpdir(), 'langsys-vue-mutations-')), 'tree');
    git('-C', root, 'worktree', 'add', '--detach', dir, head);
    try {
        // No cap on the diff: Node's default 1 MiB would cut a large one short, and the cut patch fails to apply.
        const diff = spawnSync('git', ['-C', root, 'diff', '--binary', 'HEAD'], {
            encoding: 'buffer',
            maxBuffer: Infinity,
        }).stdout;
        if (diff.length) {
            const applied = spawnSync('git', ['-C', dir, 'apply', '--whitespace=nowarn'], { input: diff });
            if (applied.status !== 0) throw new Error(`could not apply the checkout's changes: ${applied.stderr}`);
        }
        const untracked = git('-C', root, 'ls-files', '--others', '--exclude-standard', '-z')
            .split('\0')
            .filter(Boolean);
        for (const file of untracked) {
            mkdirSync(dirname(join(dir, file)), { recursive: true });
            copyFileSync(join(root, file), join(dir, file));
        }
        symlinkSync(resolve(root, 'node_modules'), join(dir, 'node_modules'));
        console.log(
            `Worktree at HEAD ${head.slice(0, 7)}${diff.length || untracked.length ? ", plus the checkout's uncommitted changes" : ''}.\n`
        );
        const r = spawnSync(process.execPath, [join(dir, '_dev_', 'mutations.mjs'), ...process.argv.slice(2)], {
            cwd: dir,
            stdio: 'inherit',
            env: { ...process.env, LANGSYS_MUTATIONS_IN_WORKTREE: '1' },
        });
        return r.status ?? 1;
    } finally {
        git('-C', root, 'worktree', 'remove', '--force', dir);
        rmSync(dirname(dir), { recursive: true, force: true });
    }
}

// Compared as real paths: the worktree lives under the temporary directory, which macOS reaches
// through a symlink (/var → /private/var), and a path compared as given would never match.
const isMain =
    process.argv[1] !== undefined &&
    realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isMain && !process.env.LANGSYS_MUTATIONS_IN_WORKTREE) process.exit(runInWorktree());
if (isMain) main();

function main() {
    const args = process.argv.slice(2);
    const contract = args.includes('--contract');
    const passAt = args.indexOf('--pass');
    const start = passAt >= 0 ? Number(args[passAt + 1]) : undefined;
    const only = args.filter((a, i) => !a.startsWith('--') && (passAt < 0 || i !== passAt + 1));
    if (contract) {
        if (start === undefined || !Number.isInteger(start) || start < 0) {
            console.error(
                '--contract needs --pass N: the first pass this run may take (test/helpers/contract-worlds.ts).'
            );
            process.exit(2);
        }
        if (!process.env.LANGSYS_CONTRACT_TARGET || !process.env.LANGSYS_CONTRACT_CLONE_ROOT) {
            console.error(
                '--contract runs against the SDK test clone: set LANGSYS_CONTRACT_TARGET and LANGSYS_CONTRACT_CLONE_ROOT (contract-fixture/README.md).'
            );
            process.exit(2);
        }
    }

    const originals = new Map();
    const restoreAll = () => {
        for (const [file, bytes] of originals) writeFileSync(file, bytes);
        originals.clear();
    };
    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
            restoreAll();
            process.exit(130);
        });
    }

    const exec = (cmd, args, env = {}) => {
        const r = spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', ...env } });
        const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
        const failed = /Tests\s+(\d+)\s+failed/.exec(out)?.[1];
        const tsErrors = (out.match(/error TS\d+/g) ?? []).length;
        return { status: r.status, failed: failed ? Number(failed) : 0, tsErrors, out };
    };
    const unitRun = (files) => exec('npx', ['vitest', 'run', '--project', 'unit', ...files]);
    const contractRun = (file, pass) =>
        exec('npx', ['vitest', 'run', '--project', 'contract', file], { LANGSYS_CONTRACT_PASS: String(pass) });

    const occurrences = (haystack, needle) => {
        let n = 0;
        for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
        return n;
    };
    const unitFiles = (m) => (m.check.files ?? []).filter((f) => !isContractFile(f));
    const contractFiles = (m) => (m.check.files ?? []).filter(isContractFile);

    const chosen = only.length ? MUTATIONS.filter((m) => only.includes(m.id)) : MUTATIONS;

    console.log('Baseline — the suite and the typecheck must be green before any mutation means anything.');
    const baseTests = unitRun([]);
    const baseTypes = exec(typecheck.cmd, typecheck.args);
    if (baseTests.status !== 0 || baseTypes.status !== 0) {
        console.error(
            `Baseline is not green (vitest exit ${baseTests.status}, tsc exit ${baseTypes.status}). Aborting.`
        );
        process.exit(1);
    }

    // A mutation's unit files, mutated: RED, or not red (survived, or no unit file to run).
    const tryUnit = (m) => {
        if (m.check === typecheck) {
            const r = exec(typecheck.cmd, typecheck.args);
            return { red: r.status !== 0, detail: `${r.tsErrors} TS error(s)` };
        }
        const files = unitFiles(m);
        if (!files.length) return { red: false, detail: 'no unit file' };
        const r = unitRun(files);
        return { red: r.status !== 0, detail: `${r.failed} failed` };
    };
    const mutate = (m, body) => {
        const source = readFileSync(m.file, 'utf8');
        const stale = m.edits.filter((e) => occurrences(source, e.find) !== 1);
        if (stale.length) return { stale: `STALE — ${stale.length} snippet(s) not found exactly once` };
        originals.set(m.file, source);
        try {
            writeFileSync(
                m.file,
                m.edits.reduce((s, e) => s.replace(e.find, e.replace), source)
            );
            return body();
        } finally {
            restoreAll();
        }
    };

    const rows = [];
    let bad = 0;
    if (!contract) {
        console.log('Baseline green.\n');
        const clone = [];
        for (const m of chosen) {
            const result = mutate(m, () => tryUnit(m));
            if (result.stale) {
                rows.push({ m, result: result.stale });
                bad++;
            } else if (result.red) rows.push({ m, result: `RED — ${result.detail}` });
            else if (contractFiles(m).length) {
                rows.push({
                    m,
                    result: `NEEDS THE CLONE — ${unitFiles(m).length ? 'its unit files stay green' : 'no unit file'}`,
                });
                clone.push(m.id);
            } else {
                rows.push({ m, result: 'GREEN — mutation survived' });
                bad++;
            }
        }
        report(rows);
        const post = unitRun([]);
        if (post.status !== 0) {
            console.error('\nPost-run suite is not green — a restore may have failed. Check `git diff`.');
            process.exit(1);
        }
        const red = rows.length - bad - clone.length;
        console.log(`\n${red}/${rows.length} mutations turned their unit check red; post-run suite green.`);
        if (clone.length)
            console.log(
                `${clone.length} need the SDK test clone: npm run test:mutations -- --contract --pass N ${clone.join(' ')}`
            );
        process.exit(bad ? 1 : 0);
    }

    // --contract: the mutations whose evidence is on the clone.
    const needing = chosen.filter((m) => contractFiles(m).length);
    const files = [...new Set(needing.flatMap(contractFiles))];
    for (const file of files) {
        const r = contractRun(file, start);
        if (r.status !== 0) {
            console.error(
                `Baseline: ${file} is not green at pass ${start} (${r.failed} failed). Aborting.\n${r.out.slice(-4000)}`
            );
            process.exit(1);
        }
    }
    console.log(
        `Baseline green: the unit suite, the typecheck, and ${files.length} contract file(s) at pass ${start}.\n`
    );
    for (const m of needing) {
        const result = mutate(m, () => {
            const unit = tryUnit(m);
            if (unit.red) return { red: true, detail: `${unit.detail} in its unit files; the clone was not needed` };
            const ran = contractFiles(m).map((f) => ({ f, pass: contractPassOf(m, f, start), r: null }));
            for (const run of ran) {
                run.r = contractRun(run.f, run.pass);
                if (run.r.status !== 0) break;
            }
            const failing = ran.filter((x) => x.r && x.r.status !== 0);
            return failing.length
                ? {
                      red: true,
                      detail: failing.map((x) => `${x.r.failed} failed in ${x.f} at pass ${x.pass}`).join('; '),
                  }
                : { red: false };
        });
        if (result.stale) {
            rows.push({ m, result: result.stale });
            bad++;
        } else if (result.red) rows.push({ m, result: `RED — ${result.detail}` });
        else {
            rows.push({ m, result: 'GREEN — mutation survived on the clone' });
            bad++;
        }
    }
    report(rows);
    console.log(`\n${rows.length - bad}/${rows.length} mutations that need the clone turned their check red.`);
    process.exit(bad ? 1 : 0);
}

function report(rows) {
    console.log('| id | rules | mutation | check | result |');
    console.log('| --- | --- | --- | --- | --- |');
    for (const { m, result } of rows)
        console.log(`| ${m.id} | ${m.rules} | ${m.what} | \`${m.check.label}\` | ${result} |`);
}
