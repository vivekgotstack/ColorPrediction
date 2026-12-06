import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Chroma",
    short_name: "Chroma",
    start_url: "/",
    scope: "/",
    display: "standalone",
    theme_color: "#100d17",
    background_color: "#0b0911",
    icons: [
      { src: "/chroma-192.png", sizes: "192x192", type: "image/png" },
      { src: "/chroma-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
