import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Chroma | Color Prediction",
  description: "A live color prediction table with timed rounds and play credits.",
  manifest: "/manifest.webmanifest",
  icons: { icon: "/chroma-192.png", apple: "/chroma-192.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
