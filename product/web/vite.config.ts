// One Vite project, two sites: `--mode app` serves and builds the play app (app.<domain>), `--mode landing` the landing
// page (the root domain). Both share src/ (design system, API client); only the app loads Solana code.
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const SITES = { app: { port: 5174 }, landing: { port: 5173 } } as const;
/** Each site's pages (its Vite root's HTML files): the landing site also serves the docs at /docs/ and the 404 page. */
const PAGES: Record<keyof typeof SITES, string[]> = {
  app: ["index.html"],
  landing: ["index.html", "docs/index.html", "404.html"],
};
type Site = keyof typeof SITES;

export default defineConfig(({ mode }) => {
  if (!(mode in SITES)) throw new Error(`vite --mode must be one of ${Object.keys(SITES).join(", ")} (got ${mode})`);
  const site = mode as Site;
  const src = fileURLToPath(new URL("./src", import.meta.url));
  const envDir = fileURLToPath(new URL(".", import.meta.url));
  // The simulation is a build-time choice: an API build compiles it out entirely (no chunk, no simulated keys).
  const env = loadEnv(mode, envDir, "VITE_");
  const simulation = env.VITE_DATA !== "api";
  const root = fileURLToPath(new URL(`./${site}`, import.meta.url));
  // Social cards need an absolute image URL: the pages' heads say %SITE_URL% (the same default as src/lib/env.ts).
  const siteUrl = env.VITE_SITE_URL ?? "http://localhost:5173";
  return {
    root,
    envDir,
    define: { __SIMULATION__: JSON.stringify(simulation) },
    publicDir: fileURLToPath(new URL("./public", import.meta.url)),
    resolve: { alias: { "@": src } },
    plugins: [
      react(),
      tailwindcss(),
      { name: "site-url", transformIndexHtml: (html: string) => html.replaceAll("%SITE_URL%", siteUrl) },
    ],
    server: { port: SITES[site].port, strictPort: true },
    preview: { port: SITES[site].port + 100, strictPort: true },
    build: {
      outDir: fileURLToPath(new URL(`./dist/${site}`, import.meta.url)),
      emptyOutDir: true,
      target: "es2022",
      rollupOptions: { input: PAGES[site].map((p) => `${root}/${p}`) },
    },
  };
});
