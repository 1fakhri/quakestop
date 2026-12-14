import type { Metadata, Viewport } from "next";
// Barlow (+ Semi Condensed for dense tables) and JetBrains Mono, all SIL OFL 1.1, bundled from @fontsource (no network).
import "@fontsource/barlow/400.css";
import "@fontsource/barlow/500.css";
import "@fontsource/barlow/600.css";
import "@fontsource/barlow/700.css";
import "@fontsource/barlow-semi-condensed/400.css";
import "@fontsource/barlow-semi-condensed/500.css";
import "@fontsource/barlow-semi-condensed/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "QuakeStop console", template: "%s · QuakeStop" },
  description: "Operator console for QuakeStop, an earthquake safe-stop controller for a metro line on QNX.",
};

export const viewport: Viewport = { themeColor: "#0f1113", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
