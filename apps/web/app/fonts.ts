import localFont from "next/font/local";

/*
 * Self-hosted from app/fonts (the Latin files Google Fonts serves, taken
 * from @fontsource 5.3.0; SIL OFL 1.1, licenses alongside), so builds never
 * fetch from Google: `next/font/google`
 * downloads at build time and intermittently failed CI when Google's CSS
 * response changed shape. next/font still emits the files into the bundle
 * and reserves metrics with a `size-adjust` fallback, so there is no layout
 * shift — the "loaded locally" requirement in prompts/web.md WEB PHASE 0.
 */
export const fontSans = localFont({
  src: "./fonts/inter-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-sans",
});

export const fontDisplay = localFont({
  src: [
    { path: "./fonts/sora-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/sora-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/sora-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-display",
});
