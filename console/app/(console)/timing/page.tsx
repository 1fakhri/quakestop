import type { Metadata } from "next";
import { TimingScreen } from "@/components/screens/TimingScreen";

export const metadata: Metadata = { title: "Timing" };

export default function TimingPage() {
  return <TimingScreen />;
}
