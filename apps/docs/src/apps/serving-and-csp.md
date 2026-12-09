---
title: Serving rules and CSP
description: "How Helix serves an app: the Content-Security-Policy every page gets, which CDNs load without a grant, the ban on app service workers, SPA fallback and caching, reserved paths, and the offline capability with its build pitfalls."
---

# Serving rules and CSP

The platform serves your build output as it is, and attaches a few rules to
every response. Most of them can't be worked around after the fact, so check
them before choosing libraries or a build layout.

## The Content-Security-Policy

With the default install settings and no approved external origins, app assets carry this policy:

```
default-src 'self';
script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' <CDNs>;
style-src  'self' 'unsafe-inline' https://fonts.googleapis.com <CDNs>;
font-src   'self' data: https://fonts.gstatic.com <CDNs>;
img-src    https: data: blob:;
media-src  'self' data: blob:;
connect-src 'self';
worker-src 'self' blob:;
form-action 'self'; frame-ancestors 'none'; base-uri 'self';
report-uri /_csp-report
```

`<CDNs>` stands for these hosts, which need no grant: `cdnjs.cloudflare.com`,
`cdn.jsdelivr.net`, `unpkg.com`, `esm.sh`, and `cdn.tailwindcss.com`.

If your install restricts image origins, the baseline `img-src` is
`'self' data: blob:`. Bundle images with the app or request an
`externalOrigins` grant for the image host. [Browser image policy](/deploy/configuration#browser-image-policy)

The rule that matters most is **`connect-src 'self'`**: the page can't
`fetch()`, open a WebSocket to, or stream from any other origin. You have two
options:

- Route the call through the [fetch proxy](./gateway#calling-external-apis),
  `/_api/fetch/<url>`. This needs a `fetch.origins` grant.
- Ask for an `externalOrigins` grant, which adds the origin to `connect-src` and
  `img-src`. Use it for public, keyless APIs that allow cross-origin requests.
  Specify an HTTPS URL for one host. The grant covers its entire origin,
  including when the URL contains a path. Helix rejects wildcard hosts,
  single-label names, `.localhost` and `.local` names, and private, loopback
  or link-local IP literals. The browser resolves approved DNS names on the
  user’s network.

Both grants need admin approval. Each upload runs a CSP lint that warns about
origins this policy will block, so read those warnings before you promote.

## Supported file types

A bundle may contain only these file types. A deploy that includes any other
type is rejected, and the portal drops it from a folder upload with a warning.
Each file is served with the Content-Type shown by its group.

- **Pages, scripts and data:** `.html`, `.htm`, `.css`, `.js`, `.mjs`, `.json`,
  `.map`, `.txt`, `.xml`, `.webmanifest`, `.wasm`, `.pdf`
- **Images:** `.svg`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.ico`
- **Fonts:** `.woff`, `.woff2`, `.ttf`, `.otf`, `.eot`
- **Video:** `.mp4`, `.m4v`, `.webm`, `.ogv`, `.mov`
- **Audio:** `.mp3`, `.m4a`, `.aac`, `.wav`, `.flac`, `.ogg`, `.oga`, `.opus`,
  `.weba`
- **Captions:** `.vtt` (WebVTT, for `<track>`). Convert `.srt` subtitles to
  WebVTT first.

Media files follow the app's visibility like every other file, so a private
app's videos need the viewer to be signed in. Not every browser plays every
format: `.mp4` (H.264) plays everywhere, and `.mov` plays only in some browsers.

## Other serving rules

- **No service worker of your own.** A request to register one is refused with
  `403`. Plain web workers are fine. For offline use, ask for the
  [offline capability](#offline) and the platform supplies the worker.
- **Client-side routing works.** A request that accepts HTML and matches no file
  gets `index.html`.
- **Caching:** HTML is served `no-cache`. Other assets get a short private cache
  with ETags.
- **Video and audio play in every browser.** Files support single byte-range
  requests, which Safari needs for `<video>` and `<audio>`.
- **Reserved paths:** the platform owns `/_api/*`, `/_auth/*`, and `/_helix/*`.
  Don't route on them.

## Offline

An app can start with no network connection if it asks for the `offline`
capability:

```yaml
offline:
  scope: /app/
```

The platform then serves its own service worker, limited to that path prefix,
and adds the registration code to your HTML. **Write no worker code and no
`register()` call.** The scope must not be the domain root or a `/_…` path. A
new grant or a scope change needs admin approval.

### Build changes

- **Serve the app from the scope.** Set your bundler's base path to `/app/`.
- **Put the build output under that directory too.** A URL path maps directly to
  a file in the bundle, so `/app/main.js` reads `app/main.js`. With Vite, that
  means `base: "./"` plus `build.outDir: "dist/app"`. Setting only the base
  produces URLs that look right and all return 404.
- **Add a root `index.html` that redirects into the scope.** The platform won't
  add one, so without it the bare domain returns 404.
- **Add a web app manifest** with `start_url: /app/`, because an offline start
  from the bare domain isn't possible:

```html
<link rel="manifest" href="./manifest.webmanifest" crossorigin="use-credentials" />
```

**`crossorigin="use-credentials"` is required on any app that isn't `public`.**
Browsers fetch a web app manifest without cookies by default. Without the
attribute, the request has no session, the platform answers `401`, and the app
silently can't be installed while everything else looks fine. This applies to
any app with a web app manifest, offline or not.

### What the grant covers

The grant covers **starting up** offline: the page and its static assets load
without a network. The rest is up to your code, and needs no grant:

- handling `/_api/*` failures;
- IndexedDB or `localStorage` for data that must survive;
- `caches.open()` for large payloads;
- sending queued work once the connection returns.

`GET /_api/me` is never served from the cache, so it works as a connectivity
check.

The platform's scripts, the fetch shim and the worker registration, are written
into your HTML when it is served, so they are cached with the page. On an
offline start, a proxied call fails as an ordinary network error you can catch,
not as a CSP violation.

The [`offline` example](https://github.com/AZX-PBC-OSS/helix/tree/main/examples/offline)
shows a complete setup.
