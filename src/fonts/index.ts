// Fonts served from files in the repo (Ryan, 2026-12-17). Two Vercel builds failed when next/font/google could not
// download a font from Google, so nothing here fetches at build time. Sources: Geist and Geist Mono from Vercel's
// `geist` npm package 1.10.0 (variable woff2, as shipped); Bebas Neue, Heebo and Titillium Web from the google/fonts
// repository (ofl/), converted TTF to woff2 unchanged. Full fonts, not Google's latin subsets, so every character
// the Google build covered is still covered. Licences sit beside each file.
import localFont from "next/font/local";

export const geistSans = localFont({ src: "./Geist-Variable.woff2", variable: "--font-geist-sans", weight: "100 900", display: "swap", fallback: ["Arial"] });
export const geistMono = localFont({ src: "./GeistMono-Variable.woff2", variable: "--font-geist-mono", weight: "100 900", display: "swap", fallback: ["ui-monospace", "monospace"] });
export const bebas = localFont({ src: "./BebasNeue-Regular.woff2", variable: "--font-bebas", weight: "400", display: "swap", fallback: ["Arial"] });
export const titillium = localFont({ display: "swap", fallback: ["Arial"], src: [
  { path: "./TitilliumWeb-Bold.woff2", weight: "700", style: "normal" },
  { path: "./TitilliumWeb-BoldItalic.woff2", weight: "700", style: "italic" },
] });
export const heebo = localFont({ src: "./Heebo-Variable.woff2", weight: "100 900", display: "swap", fallback: ["Arial"] });
