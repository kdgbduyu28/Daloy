// Made-up values for a throwaway server on this machine. Ports differ from `npm run dev` so both can run.
export const API_URL = "http://127.0.0.1:8031";
export const WEB_URL = "http://localhost:5191";
export const PASSWORD = "e2e-only-password";
export const API_KEYS = {
  "kape-tayo": "dly_e2e_kape_tayo_000000000000000000000000000",
  "banig-home": "dly_e2e_banig_home_00000000000000000000000000",
  lakad: "dly_e2e_lakad_0000000000000000000000000000000",
} as const;
export type Brand = keyof typeof API_KEYS;
