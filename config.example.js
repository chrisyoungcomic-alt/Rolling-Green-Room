// The Rolling Green Room — public configuration example.
//
// SETUP: copy this file to `config.js` in this same folder and fill in the
// two values from your Supabase project:
//   Supabase dashboard -> Project Settings -> API
//     - Project URL      -> supabaseUrl
//     - anon / public key -> supabaseAnonKey
//
// The anon key is designed to be public in a web app: Row Level Security
// (see supabase/schema.sql) is what protects the data.
// NEVER put the service_role key here or anywhere in this app.
//
// If config.js is missing or still has the placeholder values below,
// the app runs in local DEMO mode (data stays in this browser only).

window.RGR_CONFIG = {
  supabaseUrl: "https://YOUR-PROJECT-REF.supabase.co",
  supabaseAnonKey: "YOUR-SUPABASE-ANON-PUBLIC-KEY"
};
