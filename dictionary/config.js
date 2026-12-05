// The one place the API's address is written down (script.js, about.html and feedback.html read it from here).
//
// Local development: `npm run dev` in worker/ serves the API at http://localhost:8787, and this file finds it by itself.
// Production: the address of the deployed Worker below (or its custom domain, once there is one). It must match API_BASE in ../wrangler.toml.
window.MYANDICT_CONFIG = {
  API_BASE: /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? 'http://localhost:8787'
    : 'https://myandict-api.english-myanmar-dictionary-worker.workers.dev',
};

// Open the connection to the API now, in parallel with loading the page, instead of when the first request is made: on a slow
// network, setting up the connection (DNS, TCP, TLS) takes longer than the request itself.
if (window.MYANDICT_CONFIG.API_BASE && document.head) {
  var preconnect = document.createElement('link');
  preconnect.rel = 'preconnect';
  preconnect.href = window.MYANDICT_CONFIG.API_BASE;
  preconnect.crossOrigin = 'anonymous';
  document.head.appendChild(preconnect);
}
