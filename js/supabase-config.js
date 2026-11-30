/* Supabase connection settings.
   Fill these in from: Supabase dashboard > Project Settings > API.
   The anon (public) key is safe in the browser BECAUSE the database enforces
   Row Level Security. NEVER put the service_role key in any file in this site. */
window.PORTAL_SUPABASE = {
  url: "https://YOUR-PROJECT-REF.supabase.co",
  anonKey: "YOUR-ANON-PUBLIC-KEY",
  // Replace with the exact public confirmation URL before enabling email sign-up.
  confirmationUrl: "https://YOUR-SITE-DOMAIN.example/index.html",
};
