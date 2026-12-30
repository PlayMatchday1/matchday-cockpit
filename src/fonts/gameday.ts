// The player app's type for the Gameday Ops "APP" pill (Titillium Web bold italic), apart from ./index so only the
// board loads it. The same file the Offers preview uses.
import localFont from "next/font/local";

export const appPillFont = localFont({ display: "swap", fallback: ["Arial"], src: [
  { path: "./TitilliumWeb-BoldItalic.woff2", weight: "700", style: "italic" },
] });
