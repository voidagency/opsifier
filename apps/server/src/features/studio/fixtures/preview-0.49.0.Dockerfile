# syntax=docker/dockerfile:1
# Opsifier Studio preview. Made by the panel: the panel makes it again when the project is added again.
FROM node:22-bookworm-slim
COPY --from=oven/bun:1.3 /usr/local/bin/bun /usr/local/bin/bun
RUN mkdir -p /opt/opsifier-studio && cat > /opt/opsifier-studio/vite.config.mjs <<'EOF'
// The project's own Vite config, with what the Opsifier Studio needs in development.
import { pathToFileURL } from "node:url";

const vite = await import(pathToFileURL("/app/node_modules/vite/dist/node/index.js").href);
// The browser loads the inspector from the panel, which it reaches already: added to Vite's client,
// which every page of a development server loads, so that single-page and server-rendered apps alike
// have it. This server never fetches it.
const address = process.env.OPSIFIER_STUDIO_INSPECTOR_URL;
const loader = address
  ? "\n{ const script = document.createElement(\"script\"); script.src = " +
    JSON.stringify(address) +
    "; script.async = true; document.head.appendChild(script); }\n"
  : "";
const inspector = {
  name: "opsifier-studio-inspector",
  apply: "serve",
  transform: (code, module) =>
    loader !== "" && /vite\/dist\/client\/client\.mjs/.test(module) ? code + loader : undefined,
};

export default async (env) => {
  const loaded = await vite.loadConfigFromFile(env, undefined, "/app");
  return vite.mergeConfig(loaded?.config ?? {}, { plugins: [inspector], server: { allowedHosts: true } });
};
EOF
RUN printf '%s\n' \
      '#!/bin/sh' \
      'set -e' \
      'cd /app' \
      'if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --no-save; elif [ -f package-lock.json ]; then npm ci --no-audit --no-fund || npm install --no-save --no-package-lock --no-audit --no-fund; else bun install --no-save; fi' \
      'exec ./node_modules/.bin/vite dev --host 0.0.0.0 --port "$PORT" --config /opt/opsifier-studio/vite.config.mjs' \
      > /usr/local/bin/opsifier-studio-preview \
 && chmod 755 /usr/local/bin/opsifier-studio-preview \
 && chown -R 10001:10001 /opt/opsifier-studio
ENV HOME=/tmp PORT=80
USER 10001:10001
WORKDIR /app
CMD ["opsifier-studio-preview"]
