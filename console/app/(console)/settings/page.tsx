import type { Metadata } from "next";
import { SettingsScreen } from "@/components/screens/SettingsScreen";
import { readShippedPolicy } from "@/lib/policy-server";

export const metadata: Metadata = { title: "Settings" };

export default function SettingsPage() {
  return <SettingsScreen policy={readShippedPolicy()} />;
}
