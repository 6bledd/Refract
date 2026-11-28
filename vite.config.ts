import { defineConfig } from "vite";
import tauriConfig from "./src-tauri/tauri.conf.json" with { type: "json" };
// @ts-expect-error type error without @types/node package
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ command, isPreview }) => {
  if (command !== "serve" || isPreview) {
    return { clearScreen: false, build: { rolldownOptions: { input: { main: "index.html", island: "island.html" } } } };
  }

  const devUrl = new URL(tauriConfig.build.devUrl);
  const hmrHost = host || devUrl.hostname;
  const wsHost = hmrHost.includes(":") && !hmrHost.startsWith("[") ? `[${hmrHost}]` : hmrHost;
  const hmrPort = host ? 1421 : Number(devUrl.port);
  const nonce = crypto.randomUUID();
  // Keep the dev WebView's connection policy aligned with the packaged app.
  const productionCsp = tauriConfig.app.security.csp;
  const devCsp = {
    ...productionCsp,
    "style-src": `${productionCsp["style-src"]} 'nonce-${nonce}'`,
    "connect-src": `${productionCsp["connect-src"]} 'self' ws://${wsHost}:${hmrPort}`,
  };

  return {
    clearScreen: false,
    html: { cspNonce: nonce },
    server: {
      port: Number(devUrl.port),
      strictPort: true,
      host: host || false,
      hmr: host ? { protocol: "ws", host, port: hmrPort } : undefined,
      headers: {
        "Content-Security-Policy": Object.entries(devCsp)
          .map(([directive, sources]) => `${directive} ${sources}`)
          .join("; "),
      },
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
