/* Creates the one shared Supabase client (window.portalAuth).
   Supabase issues the session (a signed, expiring token with a revocable refresh
   token), hashes passwords, sends verification emails and runs MFA. */
(function () {
  const cfg = window.PORTAL_SUPABASE || {};
  if (!window.supabase || !cfg.url || !cfg.anonKey || /YOUR-/.test(cfg.url + cfg.anonKey)) {
    console.error("Sign-in is not configured: edit js/supabase-config.js");
    window.portalAuth = null;
    return;
  }
  window.portalAuth = window.supabase.createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
})();
