/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        daloy: { 50: "#eff6ff", 100: "#dbeafe", 500: "#257de0", 600: "#1d64b8", 700: "#184f91", 900: "#0f2d52" },
      },
    },
  },
  plugins: [],
};
