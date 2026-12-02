// Runtime configuration placeholder.
//
// The deployed web image overwrites this file with values from the container
// environment at start (see client/web/docker-runtime-config.sh). Local builds
// and prerendering keep it empty so src/lib/config.ts falls back to the Vite
// env vars and defaults.
window.__MAILSTR_CONFIG__ = {};
