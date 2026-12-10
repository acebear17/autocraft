# Triage dashboard frontend

React + TypeScript + Vite + Tailwind. Design: [docs/ui-design.md](../docs/ui-design.md).

```sh
pnpm install
pnpm dev      # http://127.0.0.1:5173, mock API with fixture data
pnpm build    # tsc, then dist/ (no inline scripts or styles; fonts bundled)
VITE_MOCK=1 pnpm build   # the mockup: dist/ on fixture data, no server needed
VITE_BRANDING=neutral pnpm build && VITE_BRANDING=neutral node ../scripts/web-branding.ts dist   # without the ArtCraft marks
```

The branding picks the logo (`src/ui/atoms/Logo.tsx`) and the public files: `public/` holds the ArtCraft
mark, `public-neutral/` the AutoCraft mark, whose file records where it comes from. After `vite build`,
`../scripts/web-branding.ts` swaps a neutral build's public files and icon links, records the branding in
`dist/branding.json` and checks the package; run it with the same `VITE_BRANDING` as the bundle. A build
without `VITE_BRANDING` is branded and needs no step.

A normal build talks to the dashboard server's JSON API (`src/api/http.ts`), and
the server serves `dist/` behind sign-in. The dev server and the mockup build run
against `createMockApi()` (`src/api/mock/`); pick the signed-in role with
`?as=operator|maintainer|viewer` or the user menu.

A feature is a module in `src/modules/<name>/` listed in `src/registry/index.ts`.
