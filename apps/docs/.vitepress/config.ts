import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { defineConfig } from "vitepress";
import llmstxt from "vitepress-plugin-llms";

const require = createRequire(import.meta.url);

// The public docs site, published to GitHub Pages as a project page:
// https://azx-pbc-oss.github.io/helix/ — hence the base. Content lives in
// src/. The agent skill (packages/deploy-skill) links to the /apps/ pages'
// .md twins by URL, so renaming or removing one of those pages breaks every
// skill already downloaded (ADR-0052).
//
// The llmstxt plugin generates the llmstxt.org v2 artifacts into dist/ at
// build time — llms.txt (an index structured from the sidebar), llms-full.txt
// (the whole site in one file), and a .md twin of every page — so AI agents
// and chatbots can consume the site as clean markdown. Build output only;
// never hand-create these. The sitemap needs the base in its hostname.
export default defineConfig({
  lang: "en-US",
  title: "Helix",
  description:
    "Secure hosting for AI-coded apps: static frontends, a same-origin gateway, and per-app capability grants.",
  base: "/helix/",
  srcDir: "src",
  cleanUrls: true,
  sitemap: {
    hostname: "https://azx-pbc-oss.github.io/helix/",
  },
  vite: {
    plugins: [llmstxt()],
  },
  // Publish the generated OpenAPI documents (ADR-0054) next to the reference
  // pages, at /helix/openapi/*.json, for client generators and agents.
  buildEnd(site) {
    copyFileSync(require.resolve("@azx-pbc/helix-types/manifest.schema.json"), join(site.outDir, "manifest.schema.json"));
    const dir = join(site.outDir, "openapi");
    mkdirSync(dir, { recursive: true });
    for (const name of ["app-api.json", "portal-api.json"]) {
      copyFileSync(require.resolve(`@azx-pbc/openapi/${name}`), join(dir, name));
    }
  },
  head: [
    // Head links don't get the base prefix automatically, so spell it out.
    ["link", { rel: "icon", type: "image/svg+xml", href: "/helix/favicon.svg" }],
    ["link", { rel: "alternate icon", type: "image/png", href: "/helix/favicon-256.png" }],
    ["link", { rel: "apple-touch-icon", sizes: "256x256", href: "/helix/favicon-256.png" }],
  ],
  themeConfig: {
    siteTitle: "Helix",
    nav: [
      { text: "Deploy", link: "/deploy/getting-started", activeMatch: "/deploy/" },
      { text: "Build an app", link: "/apps/quickstart", activeMatch: "/apps/" },
      { text: "Contributing", link: "/contributing" },
    ],
    sidebar: {
      "/deploy/": [
        {
          text: "Deploying Helix",
          items: [
            { text: "Getting started", link: "/deploy/getting-started" },
            { text: "Entra ID setup", link: "/deploy/entra-setup" },
            { text: "Access control", link: "/deploy/access-control" },
            { text: "Platform settings", link: "/deploy/platform-settings" },
            { text: "Database & migrations", link: "/deploy/database" },
            { text: "Azure AI Foundry", link: "/deploy/foundry" },
            { text: "Deploying updates", link: "/deploy/updates" },
            { text: "Operating background jobs", link: "/deploy/jobs" },
            { text: "Configuration reference", link: "/deploy/configuration" },
            { text: "Portal API reference", link: "/deploy/portal-api-reference" },
            { text: "Local development", link: "/deploy/local-dev" },
          ],
        },
      ],
      "/apps/": [
        {
          text: "Building apps",
          items: [
            { text: "Quickstart", link: "/apps/quickstart" },
            { text: "App manifest", link: "/apps/manifest" },
            { text: "The /_api gateway", link: "/apps/gateway" },
            { text: "Background jobs", link: "/apps/jobs" },
            { text: "Serving rules and CSP", link: "/apps/serving-and-csp" },
            { text: "Connected accounts", link: "/apps/connected-accounts" },
            { text: "Error codes", link: "/apps/errors" },
            { text: "The helix CLI", link: "/apps/cli" },
            { text: "Deploy from GitHub", link: "/apps/deploy-from-github" },
            { text: "The dev gateway", link: "/apps/dev-gateway" },
            { text: "App API reference", link: "/apps/api-reference" },
            { text: "Ejecting an app", link: "/apps/eject" },
          ],
        },
      ],
      "/": [],
    },
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: "https://github.com/AZX-PBC-OSS/helix" }],
    outline: { level: [2, 3] },
    footer: {
      message: "Published from the open-source repo.",
      copyright: "AZX PBC",
    },
  },
});
