import type { Metadata } from "next";
import { LineScreen } from "@/components/screens/LineScreen";

export const metadata: Metadata = { title: "Line" };

export default function LinePage() {
  return <LineScreen />;
}
