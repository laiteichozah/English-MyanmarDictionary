// The one place the API's address is written down (script.js, about.html and feedback.html read it from here).
//
// Local development: `npm run dev` in worker/ serves the API at http://localhost:8787, and this file finds it by itself.
// Production: put the address of your deployed Worker below (or its custom domain, e.g. https://api.example.com).
window.MYANDICT_CONFIG = {
  API_BASE: /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? 'http://localhost:8787'
    : 'https://myandict-api.YOUR-ACCOUNT.workers.dev',
};
