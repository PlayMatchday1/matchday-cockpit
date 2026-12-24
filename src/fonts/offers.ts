// The offer popup preview's fonts (Titillium Web, Heebo), apart from ./index so only the Offers page loads them.
import localFont from "next/font/local";

export const titillium = localFont({ display: "swap", fallback: ["Arial"], src: [
  { path: "./TitilliumWeb-Bold.woff2", weight: "700", style: "normal" },
  { path: "./TitilliumWeb-BoldItalic.woff2", weight: "700", style: "italic" },
] });
export const heebo = localFont({ src: "./Heebo-Variable.woff2", weight: "100 900", display: "swap", fallback: ["Arial"] });
